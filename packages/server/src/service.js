import { homedir, platform } from 'os'
import { join, basename, dirname, resolve, win32 as pathWin32 } from 'path'
import { existsSync, readFileSync, mkdirSync, unlinkSync, readdirSync, writeFileSync, chmodSync, realpathSync, statSync } from 'fs'
import { writeFileRestricted, isWindows } from './platform.js'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import { configDir, configPath } from './config-dir.js'
import { compareNodeVersions, parseNodeVersion, NODE_RANGE_TEXT } from './node-runtime-range.js'
import { keeperScriptFor, probeRuntimeSync, RuntimeRefusedError } from './runtime-preflight.js'
import { readBoundedJson } from './utils/small-file.js'
import { readStateLockWaiting } from './state-lock-receipt.js'

export const SERVICE_OPTIONS_NOTICE = 'Node.js options set in the service are not checked'
export function hasServiceOptions(content) {
  return /\bNODE_OPTIONS\b|[\\/]node(?:js)?(?:\.exe)?["']?(?:\s+|<\/string>\s*<string>)["']?--?[a-z]/i.test(content)
}

const SERVICE_LABEL = 'com.chroxy.server'
function defaultConfigDir() {
  return configDir()
}
const WRAPPER_NAME = 'service-wrapper.sh'
// Windows Task Scheduler autostart (#6647). The task name the daemon registers
// under, and the .cmd wrapper it runs (the Windows analogue of WRAPPER_NAME).
const WINDOWS_TASK_NAME = 'Chroxy'
const WINDOWS_WRAPPER_NAME = 'service-wrapper.cmd'

// Keychain coordinates for secrets resolved by the service wrapper at spawn
// time. The api-token pair mirrors keychain.js (service 'chroxy', account
// 'api-token'); the webhook pair mirrors the deployed workaround for #5490
// (service 'chroxy-discord-webhook', account 'webhook-url').
const KEYCHAIN_API_TOKEN = { service: 'chroxy', account: 'api-token', env: 'API_TOKEN' }
const KEYCHAIN_DISCORD_WEBHOOK = {
  service: 'chroxy-discord-webhook',
  account: 'webhook-url',
  env: 'CHROXY_DISCORD_WEBHOOK_URL',
}

/**
 * Escape XML special characters in a string.
 */
function escapeXml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Returns platform-specific service file paths.
 * @param {string} [plat] - Override platform (defaults to process.platform)
 */
export function getServicePaths(plat = platform()) {
  const logDir = configPath('logs')

  if (plat === 'darwin') {
    return {
      type: 'launchd',
      plistPath: join(homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`),
      logDir,
    }
  }

  if (plat === 'linux') {
    return {
      type: 'systemd',
      unitPath: join(homedir(), '.config', 'systemd', 'user', 'chroxy.service'),
      logDir,
    }
  }

  if (plat === 'win32') {
    return {
      type: 'windows',
      logDir,
    }
  }

  throw new Error(`Platform "${plat}" is not supported. Only macOS (launchd), Linux (systemd), and Windows are supported.`)
}

/**
 * Generate a macOS launchd plist XML string.
 */
/**
 * The config root to bake into a generated service definition, or null.
 *
 * launchd's `EnvironmentVariables` dict and systemd's `Environment=` lines are
 * the daemon's ENTIRE environment — neither inherits the shell that ran
 * `chroxy service install`. Since #7052 every path the installer resolves
 * (logDir, service.json, the wrapper) follows CHROXY_CONFIG_DIR, so omitting it
 * here would start a daemon whose logs land in the relocated root while its
 * state goes to ~/.chroxy: the same split-brain #7052 exists to remove, moved
 * to the service boundary, and one the operator cannot fix from their shell.
 *
 * Emitted only when set, so a default install produces a byte-identical
 * definition to before. Injectable for tests.
 *
 * @param {object} config
 * @returns {string|null}
 */
function serviceConfigDirEnv(config) {
  const raw = config?.configDirEnv !== undefined ? config.configDirEnv : process.env.CHROXY_CONFIG_DIR
  return typeof raw === 'string' && raw.trim() ? raw : null
}

export function generateLaunchdPlist(config) {
  const {
    nodePath,
    chroxyBin,
    claudeBin,
    wrapperPath,
    cwd = homedir(),
    startAtLogin = false,
    logDir = configPath('logs'),
  } = config
  const configDirEnv = serviceConfigDirEnv(config)

  // Bake a PATH that includes the node and claude bin dirs so the daemon's
  // preflight finds both under launchd's bare default PATH (#5491).
  const pathValue = buildServicePath({ nodePath, claudeBin })

  // When a wrapper is provided, exec it so keychain secrets reach the daemon
  // (#5491). Otherwise exec node+chroxy directly (legacy / no-wrapper path).
  const programArgs = wrapperPath
    ? `    <string>${escapeXml(wrapperPath)}</string>`
    : `    <string>${escapeXml(nodePath)}</string>
    <string>${escapeXml(chroxyBin)}</string>
    <string>start</string>`

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>
  <key>RunAtLoad</key>
  ${startAtLogin ? '<true/>' : '<false/>'}
  <key>KeepAlive</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>${escapeXml(cwd)}</string>
  <key>StandardOutPath</key>
  <string>${escapeXml(join(logDir, 'chroxy-stdout.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(join(logDir, 'chroxy-stderr.log'))}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(pathValue)}</string>
    <key>CHROXY_DAEMON</key>
    <string>1</string>${configDirEnv ? `
    <key>CHROXY_CONFIG_DIR</key>
    <string>${escapeXml(configDirEnv)}</string>` : ''}
  </dict>
</dict>
</plist>
`
}

/**
 * Generate a Linux systemd user unit file string.
 */
export function generateSystemdUnit(config) {
  const {
    nodePath,
    chroxyBin,
    claudeBin,
    wrapperPath,
    cwd = homedir(),
    logDir = configPath('logs'),
  } = config
  const configDirEnv = serviceConfigDirEnv(config)

  // Bake a PATH that includes the node and claude bin dirs for parity with the
  // launchd plist (#5491).
  const pathValue = buildServicePath({ nodePath, claudeBin })

  // Prefer the wrapper (resolves keychain secrets) when provided.
  const execStart = wrapperPath
    ? `ExecStart=${wrapperPath}`
    : `ExecStart="${nodePath}" "${chroxyBin}" start`

  return `[Unit]
Description=Chroxy remote terminal daemon
After=network.target

[Service]
Type=simple
${execStart}
WorkingDirectory=${cwd}
Restart=on-failure
RestartSec=5
Environment=PATH=${pathValue}
Environment=CHROXY_DAEMON=1${configDirEnv ? `
Environment=CHROXY_CONFIG_DIR=${configDirEnv}` : ''}
StandardOutput=file:${join(logDir, 'chroxy-stdout.log')}
StandardError=file:${join(logDir, 'chroxy-stderr.log')}

[Install]
WantedBy=default.target
`
}

/**
 * Returns alternative methods for running Chroxy as a service on Windows.
 * Since Windows doesn't have a native equivalent to launchd/systemd user agents,
 * we provide guidance on third-party tools and built-in alternatives.
 */
export function getWindowsAlternatives() {
  return [
    {
      name: 'Task Scheduler',
      description: 'Built-in Windows tool. Create a task that runs at logon with "Run whether user is logged on or not".',
      command: 'schtasks /create /tn "Chroxy" /tr "node <chroxy-path> start" /sc onlogon /rl highest',
    },
    {
      name: 'NSSM (Non-Sucking Service Manager)',
      description: 'Lightweight tool that wraps any executable as a Windows service. Install from nssm.cc.',
      command: 'nssm install Chroxy node <chroxy-path> start',
    },
    {
      name: 'PM2',
      description: 'Node.js process manager with Windows service support via pm2-windows-service.',
      command: 'pm2 start <chroxy-path> -- start && pm2 save && pm2-service-install',
    },
  ]
}

/**
 * Generate the Windows `.cmd` service wrapper that Task Scheduler runs (#6647).
 *
 * `schtasks`' basic `/Create` flags can neither set a working directory nor
 * capture the daemon's stdout/stderr, so — mirroring the POSIX wrapper (#5491) —
 * a small batch file sets the cwd, prepends node + claude to PATH, and runs the
 * daemon with output redirected to the log dir.
 *
 * Unlike launchd/systemd there is NO keychain to resolve here, so NOTHING
 * sensitive is written into this file or the task action: the daemon reads its
 * config/credentials from its own store at runtime (today plaintext under
 * `~/.chroxy`; DPAPI-encrypted per-user storage is planned in #6644, and the
 * wrapper runs AS the user so those creds will be reachable once it lands).
 * Keeping secrets out of the task action is an explicit #6647 goal.
 *
 * @param {object} config
 * @param {string} config.nodePath - Resolved node binary path.
 * @param {string} config.chroxyBin - Resolved chroxy CLI entry point.
 * @param {string} [config.claudeBin] - Resolved claude binary (its dir is added to PATH).
 * @param {string} [config.cwd] - Working directory for the daemon.
 * @param {string} [config.logDir] - Log directory for stdout/stderr redirection.
 * @returns {string} Windows batch (.cmd) script.
 */
export function generateWindowsServiceWrapper(config) {
  const {
    nodePath,
    chroxyBin,
    claudeBin,
    cwd = homedir(),
    logDir = configPath('logs'),
  } = config
  const configDirEnv = serviceConfigDirEnv(config)

  // Use Windows path semantics regardless of host so the generated batch is
  // correct even when this runs on a POSIX CI runner under test (#6647).
  const pathPrepend = [pathWin32.dirname(nodePath), claudeBin ? pathWin32.dirname(claudeBin) : '']
    .filter(Boolean)
    .join(';')
  const stdoutLog = pathWin32.join(logDir, 'chroxy-stdout.log')
  const stderrLog = pathWin32.join(logDir, 'chroxy-stderr.log')

  // CRLF line endings + ASCII-only (no em-dash): a .cmd is read by cmd.exe in
  // the OEM code page, where a UTF-8 em-dash renders as garbage, and CRLF is the
  // conventional/robust ending for a generated batch file (#6647 review).
  // #7162: rotate oversized captures HERE, before the `>>` redirect opens a
  // handle on them. cmd's redirect handle lacks POSIX append semantics, so
  // the daemon cannot safely truncate these in place on Windows (a truncate
  // under the open handle NUL-pads the gap on the next write); a rename
  // before the handle exists is the safe equivalent. 5242880 = 5MB, matching
  // the POSIX-side STDIO_CAPTURE_MAX_SIZE.
  const rotateCapture = (live, old) =>
    `if exist "${live}" for %%A in ("${live}") do if %%~zA gtr 5242880 move /y "${live}" "${old}"`
  const lines = [
    '@echo off',
    'rem Chroxy service wrapper - generated by `chroxy service install` (#6647).',
    'rem Runs the daemon under Windows Task Scheduler. Regenerated on every',
    'rem `service install`; edits are lost.',
    `set "PATH=${pathPrepend};%PATH%"`,
    'set "CHROXY_DAEMON=1"',
    ...(configDirEnv ? [`set "CHROXY_CONFIG_DIR=${configDirEnv}"`] : []),
    `cd /d "${cwd}"`,
    rotateCapture(stdoutLog, pathWin32.join(logDir, 'chroxy-stdout.old.log')),
    rotateCapture(stderrLog, pathWin32.join(logDir, 'chroxy-stderr.old.log')),
    `"${nodePath}" "${chroxyBin}" start >> "${stdoutLog}" 2>> "${stderrLog}"`,
  ]
  return lines.join('\r\n') + '\r\n'
}

/** Find the first service interpreter that passes the runtime probe. */
export function resolveNode22Path(options = {}) {
  const plat = options._platform || platform()
  const exec = options._exec || execFileSync
  const probe = options._probe || probeRuntimeSync
  const home = options._home || homedir()
  const exists = options._exists || existsSync
  const readDirs = options._readdir || readdirSync
  const candidates = options._candidates ? [...options._candidates] : []
  const keeper = options._keeper || join(dirname(fileURLToPath(import.meta.url)), 'state-keeper.js')

  if (!options._candidates) {
    if (plat !== 'win32') {
      candidates.push('/opt/homebrew/opt/node@22/bin/node', '/usr/local/opt/node@22/bin/node')
      const nvmDir = join(home, '.nvm', 'versions', 'node')
      if (exists(nvmDir)) {
        try {
          const dirs = readDirs(nvmDir).filter(d => parseNodeVersion(d)).sort((a, b) => {
            const a22 = parseNodeVersion(a)[0] === 22
            const b22 = parseNodeVersion(b)[0] === 22
            return a22 !== b22 ? (a22 ? -1 : 1) : compareNodeVersions(b, a)
          })
          for (const d of dirs) candidates.push(join(nvmDir, d, 'bin', 'node'))
        } catch {
          // An unreadable nvm directory does not hide the other candidates.
        }
      }
    }
    candidates.push(options._execPath || process.execPath)
    try {
      const out = exec(plat === 'win32' ? 'where' : 'which', ['node'], {
        encoding: 'utf-8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
      })
      candidates.push(...String(out).split(/\r?\n/).map(s => s.trim()).filter(Boolean))
    } catch {
      // Report the concrete candidates even when PATH lookup fails.
    }
  }

  const failures = []
  for (const exe of new Set(candidates)) {
    const report = probe({ exe, keeper })
    if (report.ok) return exe
    if (report.code !== 'not-found') failures.push(`  ${exe}: ${report.code.replaceAll('-', ' ')}`)
  }
  const install = plat === 'win32' ? 'Install a supported Node.js build using your Node.js installer or version manager' : 'Install Node.js 22 with nvm install 22'
  throw new Error(
    `Could not find a working Node.js runtime (${NODE_RANGE_TEXT}) with node:sqlite lock support.\n` +
    failures.join('\n') + `\n${install}, then re-run chroxy service install.`
  )
}

/**
 * Find the chroxy CLI entry point.
 * First checks if we're running from the monorepo source, then falls back to `which chroxy`.
 */
export function resolveChroxyBin() {
  // Check monorepo location relative to this file
  const thisDir = dirname(fileURLToPath(import.meta.url))
  const monorepoCliPath = join(thisDir, 'cli.js')
  if (existsSync(monorepoCliPath)) {
    return monorepoCliPath
  }

  // Fall back to globally installed chroxy (`where` on Windows, `which` on POSIX;
  // `where` can print several lines, so take the first resolvable one — #6647).
  try {
    const out = execFileSync(isWindows ? 'where' : 'which', ['chroxy'], { encoding: 'utf-8' })
    const resolved = out.split(/\r?\n/).map((s) => s.trim()).find((p) => p && existsSync(p))
    if (resolved) {
      return resolved
    }
  } catch {
    // not found
  }

  throw new Error(
    'Could not find chroxy CLI. Make sure you are running from the chroxy project directory\n' +
    'or install globally: npm install -g chroxy'
  )
}

/**
 * Resolve the `claude` CLI binary from the installer's environment.
 *
 * The Agent SDK requires the Claude Code CLI on PATH. launchd/systemd run the
 * daemon with a bare PATH (`/usr/bin:/bin:...`), so `claude` (commonly under
 * `~/.local/bin`) is invisible and preflight fails (#5491). We capture the
 * resolved location at install time via `which` so it can be baked into the
 * service's PATH.
 *
 * Throws with an actionable message if `claude` cannot be resolved — install
 * MUST fail loudly rather than register a job that crash-loops on preflight.
 *
 * @param {object} [options]
 * @param {(cmd: string, args: string[], opts: object) => string} [options._which]
 *   Injectable exec for testing (defaults to execFileSync).
 * @returns {string} Absolute path to the `claude` binary.
 */
export function resolveClaudeBin(options = {}) {
  const which = options._which || execFileSync
  // `where` on Windows (it can print several lines — take the first resolvable
  // one), `which` on POSIX (#6647).
  try {
    const out = which(isWindows ? 'where' : 'which', ['claude'], { encoding: 'utf-8' })
    const resolved = String(out).split(/\r?\n/).map((s) => s.trim()).find((p) => p && existsSync(p))
    if (resolved) {
      return resolved
    }
  } catch {
    // fall through to the actionable error below
  }

  throw new Error(
    "Could not find the 'claude' CLI (required by the Agent SDK).\n" +
    'Install Claude Code (https://claude.ai/code) and ensure `claude` is on your PATH,\n' +
    'then re-run `chroxy service install`. The resolved location is baked into the\n' +
    'service so the daemon can find it under launchd/systemd.'
  )
}

/**
 * Build the PATH value baked into the service definition.
 *
 * Includes the directories holding the resolved `node` and `claude` binaries
 * (deduplicated, in that priority order) ahead of the standard system dirs,
 * so the daemon's preflight finds both even under a bare launchd/systemd PATH.
 *
 * @param {object} args
 * @param {string} args.nodePath - Resolved node binary path.
 * @param {string} [args.claudeBin] - Resolved claude binary path.
 * @returns {string} Colon-separated PATH.
 */
export function buildServicePath({ nodePath, claudeBin }) {
  const dirs = []
  const push = (p) => {
    if (!p) return
    const d = dirname(p)
    if (!dirs.includes(d)) dirs.push(d)
  }
  push(nodePath)
  push(claudeBin)
  for (const sys of ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
    if (!dirs.includes(sys)) dirs.push(sys)
  }
  return dirs.join(':')
}

/**
 * Generate the service wrapper script the service definition execs.
 *
 * launchd resolves keychain items in a context where the daemon's own
 * `getToken()` fails even though `security find-generic-password` succeeds in a
 * shell spawned by the same job (#5491). This wrapper resolves the secrets via
 * `/usr/bin/security` at spawn time, exports them, and execs the server.
 *
 * Secret resolution is graceful: a failed/empty keychain read leaves the env
 * var unset so config-file / `--no-auth` setups still work. The token itself is
 * NEVER written into the plist — only this 0700 wrapper reads it.
 *
 * @param {object} config
 * @param {string} config.nodePath - Resolved node binary path.
 * @param {string} config.chroxyBin - Resolved chroxy CLI entry point.
 * @param {string} config.pathValue - PATH to export (from buildServicePath).
 * @param {string} [config.cwd] - Working directory (informational; the service
 *   definition sets the actual cwd).
 * @returns {string} POSIX sh script.
 */
export function generateServiceWrapper(config) {
  const { nodePath, chroxyBin, pathValue } = config
  const configDirEnv = serviceConfigDirEnv(config)

  const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
  const keychainBlock = ({ service, account, env }) => `
# ${env} — resolve from the keychain at spawn time (graceful: skip on failure)
if _val="$(/usr/bin/security find-generic-password -s ${sh(service)} -a ${sh(account)} -w 2>/dev/null)"; then
  if [ -n "$_val" ]; then
    export ${env}="$_val"
  fi
fi`

  return `#!/bin/sh
# Chroxy service wrapper — generated by \`chroxy service install\` (#5491).
# Resolves keychain secrets unavailable to the launchd/systemd daemon context
# and execs the server. Regenerated on every \`service install\`; edits are lost.
set -e

export PATH=${sh(pathValue)}
export CHROXY_DAEMON=1${configDirEnv ? `
export CHROXY_CONFIG_DIR=${sh(configDirEnv)}` : ''}
${keychainBlock(KEYCHAIN_API_TOKEN)}
${keychainBlock(KEYCHAIN_DISCORD_WEBHOOK)}

exec ${sh(nodePath)} ${sh(chroxyBin)} start
`
}

/**
 * Load service state from the config directory.
 * @param {string} [configDir] - Override config directory (for testing)
 * @returns {object|null}
 */
export function loadServiceState(configDir = defaultConfigDir()) {
  const statePath = join(configDir, 'service.json')
  if (!existsSync(statePath)) {
    return null
  }
  try {
    return JSON.parse(readFileSync(statePath, 'utf-8'))
  } catch {
    return null
  }
}

/**
 * Save service state to the config directory.
 * @param {object} state
 * @param {string} [configDir] - Override config directory (for testing)
 */
export function saveServiceState(state, configDir = defaultConfigDir()) {
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true })
  }
  const statePath = join(configDir, 'service.json')
  writeFileRestricted(statePath, JSON.stringify(state, null, 2))
}

function isAbsoluteServiceTarget(value, plat) {
  if (typeof value !== 'string') return false
  return plat === 'win32'
    ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}(?![?.][\\/])[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/.test(value)
    : value.startsWith('/')
}

/**
 * Read back what a POSIX service wrapper actually execs (#7161): the last
 * `exec <node> <chroxyBin> start` line. This is the ground truth for "which
 * working copy does launchd run" — service.json is only a record of it.
 *
 * @param {string} content - Wrapper script text.
 * Literal arguments after `start` (a hand-edited `--no-supervisor`) are accepted.
 *
 * @returns {{ nodePath: string, chroxyBin: string } | null} null when no
 *   recognisable exec line is present (including a Windows .cmd wrapper).
 */
function literalShellWord(word) {
  if (!word) return null
  const parts = word.match(/'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^'"\\]+/g)
  if (!parts || parts.join('') !== word) return null
  let value = ''
  for (const part of parts) {
    if (part[0] === "'") value += part.slice(1, -1)
    else if (part[0] === '"') {
      if (/[$`]/.test(part)) return null
      value += part.slice(1, -1).replace(/\\(["\\$`])/g, '$1')
    } else if (part[0] === '\\') value += part.slice(1)
    else { if (/[;$`|&<>()]/.test(part)) return null; value += part }
  }
  return value
}

// Commands that start another program: the word after `exec` is then not Node.js.
const LAUNCHERS = new Set(['env', 'caffeinate', 'nice', 'nohup', 'sudo', 'arch', 'time', 'timeout'])

// Whole shell words, so a space inside a quoted path never splits it.
const SHELL_WORD = /(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])+/g
// Quoted text and redirections, where `;`, `|` and `&` don't separate commands.
const SHELL_NOT_SEPARATOR = /'[^']*'|"(?:\\.|[^"\\])*"|\\.|&>|[<>][&|]/g

export function parseWrapperExecTarget(content, { requireAbsoluteCli = true } = {}) {
  let target = null
  const text = String(content).replace(/^[ \t]*#.*$/gm, '').replace(/\\\r?\n/g, '')
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!/^exec\s/.test(line) || /^exec\s+(?:\d*[<>])/.test(line)) continue
    const command = line.replace(/^exec\s+/, '')
    const matches = [...command.matchAll(SHELL_WORD)]
    const words = matches.map(([word]) => word)
    // After an option, `start` is that option's value, not the command.
    const start = words.findIndex((word, i) => i > 1 && literalShellWord(word) === 'start' && !literalShellWord(words[i - 1])?.startsWith('-'))
    // An unclosed quote, or a second command before `start`, leaves no single target to read.
    const unread = start > 0 ? command.slice(0, matches[start].index).replace(SHELL_WORD, '').trim() : ''
    if (unread || words.slice(0, Math.max(start, 0)).some((word) => /[;|&]/.test(word.replace(SHELL_NOT_SEPARATOR, '')))) { target = null; continue }
    const nodePath = literalShellWord(words[0])
    const chroxyBin = start > 0 ? literalShellWord(words[start - 1]) : null
    target = nodePath?.startsWith('/') && chroxyBin && !LAUNCHERS.has(basename(nodePath)) ? { nodePath, chroxyBin } : null
  }
  return target && (!requireAbsoluteCli || isAbsoluteServiceTarget(target.chroxyBin, 'linux')) ? target : null
}

/** Read the literal quoted paths emitted by the Windows wrapper. */
export function parseWindowsWrapperExecTarget(content) {
  const lines = String(content).split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line.startsWith('"')) continue
    // Whole words, so Node.js options may take separate or quoted values.
    const words = line.match(/(?:"[^"]*"|[^\s"])+/g) || []
    const start = words.indexOf('start', 2)
    const [nodePath, chroxyBin] = [words[0], words[start - 1]].map((word) => word?.match(/^"([^"%!^]+)"$/)?.[1])
    const unquoted = line.replace(/"[^"]*"/g, '""')
    if (start < 0 || !/[ \t]>>[ \t]+""[ \t]+2>>[ \t]+""$/.test(unquoted) || /[&|<%!^]/.test(unquoted) ||
      !isAbsoluteServiceTarget(nodePath, 'win32') || !isAbsoluteServiceTarget(chroxyBin, 'win32')) return null
    return { nodePath, chroxyBin }
  }
  return null
}

/** Probe the interpreter named by the installed wrapper, never service.json. */
export function probeServiceRuntime(options = {}) {
  const stateDir = options._stateDir || defaultConfigDir()
  const state = options._state || loadServiceState(stateDir)
  const plat = options._platform || state?.platform || platform()
  const wrapperPath = options._wrapperPath || state?.wrapperPath || join(stateDir,
    plat === 'win32' ? WINDOWS_WRAPPER_NAME : WRAPPER_NAME)
  let target, optionsUnchecked = false
  try {
    const content = readFileSync(wrapperPath, 'utf-8')
    optionsUnchecked = hasServiceOptions(content)
    target = plat === 'win32' ? parseWindowsWrapperExecTarget(content) : parseWrapperExecTarget(content)
    // The job text is inspected only for an options disclaimer, never evaluated.
    const servicePath = options._servicePath || state?.servicePath
    try { if (servicePath && existsSync(servicePath)) optionsUnchecked ||= hasServiceOptions(readFileSync(servicePath, 'utf-8')) } catch { optionsUnchecked = true }
  } catch {
    return { ok: false, code: 'wrapper-unreadable', wrapper: wrapperPath }
  }
  if (!target) return { ok: false, code: 'wrapper-unparseable', wrapper: wrapperPath }
  let keeper
  try {
    keeper = options._keeper || keeperScriptFor(target.chroxyBin)
  } catch (err) {
    return { ok: false, code: 'probe-script-missing', exe: target.nodePath, keeper: join(dirname(target.chroxyBin), 'state-keeper.js'), detail: err.message }
  }
  const report = (options._probe || probeRuntimeSync)({ exe: target.nodePath, keeper })
  if (optionsUnchecked) (options._warn || console.warn)(SERVICE_OPTIONS_NOTICE)
  return { ...report, optionsUnchecked }
}

/**
 * Report which tree an installed service points at, from both records.
 * `installed` is true when ANY artifact exists (state, wrapper, or the
 * launchd/systemd file) so a deleted service.json cannot make an existing
 * service look absent (#7161).
 *
 * @param {object} [options]
 * @param {string} [options._stateDir]
 * @param {string} [options._wrapperPath]
 * @param {string} [options._servicePath] - launchd plist / systemd unit
 * @returns {{ installed: boolean, hasState: boolean, recordedBin: string|null, wrapperBin: string|null,
 *   wrapperPath: string, drift: boolean }}
 */
export function inspectInstalledService(options = {}) {
  const stateDir = options._stateDir || defaultConfigDir()
  const state = loadServiceState(stateDir)
  const plat = options._platform || state?.platform || platform()
  const wrapperPath = options._wrapperPath || state?.wrapperPath || join(stateDir,
    plat === 'win32' ? WINDOWS_WRAPPER_NAME : WRAPPER_NAME)
  let wrapperBin = null
  let wrapperPresent = false
  if (existsSync(wrapperPath)) {
    wrapperPresent = true
    try {
      const parse = plat === 'win32' ? parseWindowsWrapperExecTarget : parseWrapperExecTarget
      wrapperBin = parse(readFileSync(wrapperPath, 'utf-8'))?.chroxyBin ?? null
    } catch {
      wrapperBin = null
    }
  }
  const recordedBin = state?.chroxyBin ?? null
  const servicePresent = !!options._servicePath && existsSync(options._servicePath)
  return {
    installed: !!state || wrapperPresent || servicePresent,
    // `chroxy service uninstall` needs service.json, so it only works when this is true.
    hasState: !!state,
    recordedBin,
    wrapperBin,
    wrapperPath,
    // Only a disagreement between two values we could actually read counts.
    drift: recordedBin !== null && wrapperBin !== null && recordedBin !== wrapperBin,
  }
}

/**
 * Refuse to silently re-point an existing service at another working copy
 * (#7161). `resolveChroxyBin()` resolves relative to the invoking file, so
 * running `chroxy service install` from any checkout would otherwise move the
 * launchd job to that checkout. Reinstalling needs an explicit `force`, and
 * the message names both trees.
 *
 * @param {object} args
 * @param {string} args.chroxyBin - The target this invocation would install.
 * @param {boolean} [args.force]
 * @param {object} [args.inspect] - Options for inspectInstalledService.
 * @returns {{ reinstall: boolean }} reinstall=true when force overrode an existing install.
 * @throws {Error} code SERVICE_ALREADY_INSTALLED when installed and not forced.
 */
export function assertReinstallAllowed({ chroxyBin, force = false, inspect = {} }) {
  const found = inspectInstalledService(inspect)
  if (!found.installed) return { reinstall: false }
  if (force) return { reinstall: true }

  const lines = ['Chroxy service is already installed.']
  if (found.drift) {
    lines.push(
      'Its two records disagree:',
      `  service.json records:  ${found.recordedBin}`,
      `  wrapper actually execs: ${found.wrapperBin}`,
    )
  }
  const current = found.wrapperBin || found.recordedBin
  if (current && current !== chroxyBin) {
    lines.push(
      'It is pinned to:',
      `  ${current}`,
      'This install would re-point it at:',
      `  ${chroxyBin}`,
    )
  } else if (current) {
    lines.push(`It is pinned to this same tree: ${current}`)
  } else {
    lines.push('Its target tree could not be read from service.json or the wrapper.')
  }
  const moves = current && current !== chroxyBin
  lines.push(
    moves
      ? `Re-run with --force to re-point it at ${chroxyBin} (the running daemon switches to that tree).`
      : 'Re-run with --force to rewrite its wrapper and service definition and reload the job (same tree, nothing moves).',
  )
  lines.push(
    found.hasState
      ? 'Or run "chroxy service uninstall" first to remove it.'
      : '"chroxy service uninstall" will not work here (service.json is missing); --force is the way to recover.',
  )
  const err = new Error(lines.join('\n'))
  err.code = 'SERVICE_ALREADY_INSTALLED'
  throw err
}

/**
 * Does a package's `main` resolve the way Node's CJS/ESM-legacy loader does?
 * The exact file, then with .js/.json/.node appended, then as a directory
 * holding index.js/.json/.node. Written with or without a leading "./".
 */
function resolvesAsFile(pkgDir, main) {
  const isFile = (p) => {
    try { return statSync(p).isFile() } catch { return false }
  }
  const base = resolve(pkgDir, main)
  const exts = ['.js', '.json', '.node']
  return isFile(base)
    || exts.some((e) => isFile(base + e))
    || exts.some((e) => isFile(join(base, 'index' + e)))
}

/**
 * Offline check that the tree `chroxyBin` lives in can actually start (#7161).
 * KeepAlive turns one missing dependency into an infinite respawn loop under
 * launchd, so this fails the install instead. Reads package.json and stats
 * files only — no network, no `npm`, a few milliseconds.
 *
 * For each runtime `dependencies` entry it requires `node_modules/<name>/package.json`
 * to resolve by Node's walk-up rule (hoisting is honoured), and, when that
 * package declares a relative `main`, that file to exist (an unbuilt workspace
 * package has a link but no `dist/`). A tree whose package.json cannot be found
 * is a failure, never a pass: "cannot check" must not read as "nothing to check".
 *
 * @param {string} chroxyBin
 * @returns {{ root: string|null, problems: string[] }}
 */
export function checkChroxyTree(chroxyBin) {
  let real
  try {
    real = realpathSync(chroxyBin)
  } catch {
    return { root: null, problems: [`${chroxyBin} does not exist`] }
  }
  let root = dirname(real)
  while (!existsSync(join(root, 'package.json'))) {
    const parent = dirname(root)
    if (parent === root) {
      return { root: null, problems: [`no package.json found above ${real}, so its dependencies cannot be verified`] }
    }
    root = parent
  }
  let pkg
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'))
  } catch (err) {
    return { root, problems: [`${join(root, 'package.json')} is unreadable: ${err.message}`] }
  }
  const deps = Object.keys(pkg.dependencies || {})
  const problems = []
  for (const name of deps) {
    let dir = root
    let found = null
    for (;;) {
      const candidate = join(dir, 'node_modules', name)
      if (existsSync(join(candidate, 'package.json'))) { found = candidate; break }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    if (!found) {
      problems.push(`${name} is not installed`)
      continue
    }
    try {
      const main = JSON.parse(readFileSync(join(found, 'package.json'), 'utf-8')).main
      if (typeof main === 'string' && main !== '' && !resolvesAsFile(found, main)) {
        problems.push(`${name} is linked but its entry ${main} is missing (not built?)`)
      }
    } catch (err) {
      problems.push(`${name} has an unreadable package.json: ${err.message}`)
    }
  }
  return { root, problems }
}

/**
 * Throw an actionable error when the target tree cannot start (see checkChroxyTree).
 * @param {string} chroxyBin
 */
export function assertChroxyTreeReady(chroxyBin) {
  const { root, problems } = checkChroxyTree(chroxyBin)
  if (problems.length === 0) return
  const shown = problems.slice(0, 10).map((p) => `  - ${p}`)
  if (problems.length > 10) shown.push(`  - ...and ${problems.length - 10} more`)
  const err = new Error(
    `The chroxy tree at ${root || chroxyBin} cannot start, so installing the service would make launchd/systemd crash-loop:\n` +
    `${shown.join('\n')}\n` +
    `Run "npm install" in ${root || 'that tree'} (and build any workspace packages), then re-run "chroxy service install".`
  )
  err.code = 'SERVICE_TREE_NOT_READY'
  throw err
}

/**
 * Write the service wrapper script to disk with 0700 perms (owner rwx only).
 *
 * The wrapper resolves keychain secrets at spawn time (#5491); it is owner-only
 * executable because it is what the service execs and it reads secrets.
 *
 * @param {string} wrapperPath - Absolute path to write the wrapper to.
 * @param {string} content - Wrapper script body (from generateServiceWrapper).
 * @returns {string} The wrapper path written.
 */
export function writeServiceWrapper(wrapperPath, content) {
  const dir = dirname(wrapperPath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  // 0600 first (no world/group bits during the write window), then 0700 so the
  // service can exec it. The script holds no secret itself — only the security
  // invocations that read them — but owner-only is defense in depth.
  writeFileSync(wrapperPath, content, { mode: 0o600 })
  chmodSync(wrapperPath, 0o700)
  return wrapperPath
}

/**
 * Install Chroxy as a system daemon.
 * Generates the appropriate service file, writes it, and optionally registers it.
 *
 * @param {object} config
 * @param {string} config.nodePath - Path to the replacement Node.js binary
 * @param {string} config.chroxyBin - Path to chroxy CLI entry point
 * @param {string} [config.claudeBin] - Path to the claude CLI (baked into PATH)
 * @param {string} [config.cwd] - Working directory for sessions
 * @param {boolean} [config.startAtLogin] - Start on login
 * @param {string} [config._servicePath] - Override service file path (testing)
 * @param {string} [config._logDir] - Override log directory (testing)
 * @param {string} [config._stateDir] - Override state directory (testing)
 * @param {string} [config._wrapperPath] - Override wrapper script path (testing)
 * @param {boolean} [config._skipRegister] - Skip launchctl/systemctl registration (testing)
 * @param {boolean} [config.force] - Re-point an already-installed service (#7161).
 *   Without it an existing install is never touched.
 * @param {(cmd: string, args: string[], opts: object) => void} [config._exec]
 *   Injectable exec for testing (defaults to execFileSync).
 * @param {Function} [config._probe] - Runtime probe override (testing)
 * @param {string} [config._keeper] - Probe script override (testing)
 * @param {Function} [config._generateWrapper] - Override the wrapper generator (testing the read-back check)
 * @param {string} [config._platform] - Override platform (testing)
 */
export function installService(config) {
  const plat = config._platform || platform()
  const paths = getServicePaths(plat)
  if (!isAbsoluteServiceTarget(config.nodePath, plat) || !isAbsoluteServiceTarget(config.chroxyBin, plat)) {
    throw new Error('Service Node.js and Chroxy CLI paths must be absolute; refusing to install relative targets.')
  }

  // #7161: refuse to silently re-point an existing service at the invoking tree.
  // Runs before anything is written so a refusal leaves the install untouched.
  const stateDirForGuard = config._stateDir || defaultConfigDir()
  const hadState = !!loadServiceState(stateDirForGuard)
  const { reinstall } = assertReinstallAllowed({
    chroxyBin: config.chroxyBin,
    force: config.force === true,
    inspect: {
      _platform: plat,
      _stateDir: stateDirForGuard,
      _wrapperPath: config._wrapperPath
        || (plat === 'win32' ? join(stateDirForGuard, WINDOWS_WRAPPER_NAME) : undefined),
      _servicePath: plat === 'win32'
        ? undefined
        : config._servicePath || (plat === 'darwin' ? paths.plistPath : paths.unitPath),
    },
  })

  let keeper
  try {
    keeper = config._keeper || keeperScriptFor(config.chroxyBin)
  } catch (err) {
    throw new RuntimeRefusedError({ ok: false, code: 'probe-script-missing', exe: config.nodePath, keeper: join(dirname(config.chroxyBin), 'state-keeper.js'), detail: err.message }, 'service')
  }

  if (plat === 'win32') {
    const runtime = (config._probe || probeRuntimeSync)({ exe: config.nodePath, keeper })
    if (!runtime.ok) throw new RuntimeRefusedError(runtime, 'service')
    return installWindowsService(config, paths, reinstall)
  }

  const servicePath = config._servicePath || (plat === 'darwin' ? paths.plistPath : paths.unitPath)
  const logDir = config._logDir || paths.logDir
  const stateDir = stateDirForGuard
  const wrapperPath = config._wrapperPath || join(stateDir, WRAPPER_NAME)
  const exec = config._exec || execFileSync

  // Bake the resolved binary locations into the service PATH so the daemon's
  // preflight finds node + claude under the bare launchd/systemd PATH (#5491).
  const pathValue = buildServicePath({
    nodePath: config.nodePath,
    claudeBin: config.claudeBin,
  })

  // What exists before this attempt writes anything: rollback removes only what
  // this attempt created (#8890).
  const preexisting = snapshotExisting([servicePath, wrapperPath])

  // Write the wrapper that resolves keychain secrets at spawn time (#5491).
  const wrapperContent = (config._generateWrapper || generateServiceWrapper)({
    nodePath: config.nodePath,
    chroxyBin: config.chroxyBin,
    pathValue,
    cwd: config.cwd || homedir(),
  })

  // Validate the generated target before writing or replacing an existing job.
  const assertTarget = (target) => {
    if (!target || target.chroxyBin !== config.chroxyBin || target.nodePath !== config.nodePath) {
      throw new Error(
        `The service wrapper at ${wrapperPath} does not exec ${config.chroxyBin} ` +
        `(read back: ${target ? target.chroxyBin : 'unparseable'}); refusing to record a target it does not run.`
      )
    }
  }
  assertTarget(parseWrapperExecTarget(wrapperContent))
  if (hasServiceOptions(wrapperContent)) console.warn(SERVICE_OPTIONS_NOTICE)
  const runtime = (config._probe || probeRuntimeSync)({ exe: config.nodePath, keeper })
  if (!runtime.ok) throw new RuntimeRefusedError(runtime, 'service')
  writeServiceWrapper(wrapperPath, wrapperContent)
  const execTarget = parseWrapperExecTarget(readFileSync(wrapperPath, 'utf-8'))
  assertTarget(execTarget)

  // Generate service file content
  const genConfig = {
    nodePath: config.nodePath,
    chroxyBin: config.chroxyBin,
    claudeBin: config.claudeBin,
    wrapperPath,
    cwd: config.cwd || homedir(),
    startAtLogin: config.startAtLogin || false,
    logDir,
  }

  let content
  if (plat === 'darwin') {
    content = generateLaunchdPlist(genConfig)
  } else {
    content = generateSystemdUnit(genConfig)
  }

  // Create log directory
  if (!existsSync(logDir)) {
    mkdirSync(logDir, { recursive: true })
  }

  // Create service file parent directory
  const serviceDir = dirname(servicePath)
  if (!existsSync(serviceDir)) {
    mkdirSync(serviceDir, { recursive: true })
  }

  // Write service file
  writeFileRestricted(servicePath, content)

  // Register with system (unless testing). A throw here leaves the definition and
  // wrapper just written; a first install rolls them back (#8890).
  if (!config._skipRegister) {
    try {
    if (plat === 'darwin') {
      if (reinstall) {
        // launchd refuses to bootstrap a label that is already loaded; a forced
        // re-point must unload the old definition first. Not loaded is fine.
        try {
          exec('launchctl', ['bootout', `gui/${process.getuid()}/${SERVICE_LABEL}`], { stdio: 'ignore' })
        } catch {
          // not currently loaded
        }
      }
      exec('launchctl', ['bootstrap', `gui/${process.getuid()}`, servicePath])
    } else {
      if (reinstall) exec('systemctl', ['--user', 'daemon-reload'])
      exec('systemctl', ['--user', 'enable', '--now', 'chroxy.service'])
    }
    } catch (err) {
      rollbackFreshInstall({ hadState, reinstall, preexisting }, [servicePath, wrapperPath])
      throw err
    }
  }

  // Save state
  saveServiceState({
    installedAt: new Date().toISOString(),
    platform: plat,
    servicePath,
    nodePath: config.nodePath,
    chroxyBin: execTarget.chroxyBin,
    claudeBin: config.claudeBin,
    wrapperPath,
    cwd: genConfig.cwd,
    startAtLogin: genConfig.startAtLogin,
  }, stateDir)
}

/** The subset of `paths` that exist right now. */
function snapshotExisting(paths) {
  return new Set(paths.filter((p) => p && existsSync(p)))
}

/**
 * Undo the files a FAILED first install left behind (#8890). The service
 * definition and wrapper are written before the service manager is asked to
 * register them, and service.json only after; so a registration that throws left
 * files that look like an install (and made the desktop app wait for a service
 * that does not exist) with no service.json for `service uninstall` to work from.
 *
 * Removes only what THIS attempt created, and never on a reinstall: a recognised
 * existing install (`reinstall`, which `assertReinstallAllowed` also grants from a
 * definition or wrapper with no service.json) may still be registered and needs
 * every file it had.
 *
 * @param {{ hadState: boolean, reinstall: boolean, preexisting: Set<string> }} guard
 * @param {string[]} paths
 */
function rollbackFreshInstall({ hadState, reinstall, preexisting }, paths) {
  if (hadState || reinstall) return
  for (const p of paths) {
    if (!p || preexisting.has(p)) continue
    try {
      if (existsSync(p)) unlinkSync(p)
    } catch {
      // best effort: the original registration error is the one to report
    }
  }
}

/**
 * Register Chroxy as a Windows autostart via Task Scheduler (#6647).
 *
 * Writes the `.cmd` wrapper, then `schtasks /Create /TN Chroxy /TR <wrapper>
 * /SC ONLOGON /RL HIGHEST /IT /F`:
 *   - `/SC ONLOGON`  — start when the user logs on (NOT `/SC ONSTART`).
 *   - `/RL HIGHEST`  — run with the user's highest privileges.
 *   - `/IT`          — interactive token: run only while the user is logged on,
 *                      using their session token, so NO stored password is
 *                      required (schtasks would otherwise prompt for one).
 *   - `/F`           — overwrite an existing task (idempotent reinstall).
 *
 * ONLOGON + `/IT` (vs `/SC ONSTART` with `/RU SYSTEM`) is deliberate: Chroxy is a
 * per-user dev daemon. Running at boot as SYSTEM would start it before anyone
 * logs on, as SYSTEM rather than the user — no interactive session, and (once
 * per-user credential encryption lands, DPAPI, #6644) no access to the user's
 * credentials — wrong for this workload. The trade-off (daemon starts at logon,
 * not boot) is documented for the user in `service-cmd.js`.
 *
 * NOTE: creating an ONLOGON task requires an elevated (Administrator) token —
 * a non-elevated `schtasks /Create /SC ONLOGON` fails with "Access is denied."
 * The catch below surfaces that stderr and tells the user to re-run elevated.
 *
 * @param {object} config - Same shape as installService's config.
 * @param {object} paths - getServicePaths('win32') result.
 * @returns {{ installed: true, platform: 'win32', taskName: string, wrapperPath: string }}
 */
function installWindowsService(config, paths, reinstall = false) {
  const stateDir = config._stateDir || defaultConfigDir()
  const logDir = config._logDir || paths.logDir
  const wrapperPath = config._wrapperPath || join(stateDir, WINDOWS_WRAPPER_NAME)
  const taskName = config._taskName || WINDOWS_TASK_NAME
  const exec = config._exec || execFileSync
  const cwd = config.cwd || homedir()
  const hadState = !!loadServiceState(stateDir)
  const preexisting = snapshotExisting([wrapperPath])

  // Write the wrapper Task Scheduler runs (sets cwd + PATH + log redirection).
  const wrapperContent = generateWindowsServiceWrapper({
    nodePath: config.nodePath,
    chroxyBin: config.chroxyBin,
    claudeBin: config.claudeBin,
    cwd,
    logDir,
  })
  const target = parseWindowsWrapperExecTarget(wrapperContent)
  if (!target || target.nodePath !== config.nodePath || target.chroxyBin !== config.chroxyBin) {
    throw new Error(`The service wrapper at ${wrapperPath} has an unparseable exec target; refusing to install it.`)
  }
  if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true })
  writeServiceWrapper(wrapperPath, wrapperContent)

  // Register the scheduled task. `/TR` is quoted so a wrapper path with spaces
  // runs correctly; it holds only the wrapper path — never a secret (#6647).
  if (!config._skipRegister) {
    try {
      exec('schtasks', [
        '/Create',
        '/TN', taskName,
        '/TR', `"${wrapperPath}"`,
        '/SC', 'ONLOGON',
        '/RL', 'HIGHEST',
        '/IT',
        '/F',
      ], { stdio: 'pipe' })
    } catch (err) {
      // `schtasks` runs with piped stdio, so on failure execFileSync throws a
      // generic "Command failed" and drops the real reason. Surface schtasks'
      // stderr, and — since creating an ONLOGON task requires elevation, so a
      // non-elevated install fails with "Access is denied." — add the fix (#6647).
      rollbackFreshInstall({ hadState, reinstall, preexisting }, [wrapperPath])
      const detail = String(err?.stderr || '').trim()
      const denied = /access is denied/i.test(detail)
      throw new Error(
        `schtasks could not register the Chroxy task${detail ? `: ${detail}` : ` (${err.message})`}` +
        (denied
          ? '\nRegistering a logon-triggered task requires elevation — run `chroxy service install` from an Administrator terminal.'
          : ''),
      )
    }
  }

  saveServiceState({
    installedAt: new Date().toISOString(),
    platform: 'win32',
    taskName,
    // servicePath mirrors the wrapper so the generic uninstall cleanup removes it.
    servicePath: wrapperPath,
    wrapperPath,
    nodePath: config.nodePath,
    chroxyBin: config.chroxyBin,
    claudeBin: config.claudeBin,
    cwd,
    // ONLOGON always starts the daemon at login; there is no separate toggle.
    startAtLogin: true,
  }, stateDir)

  return { installed: true, platform: 'win32', taskName, wrapperPath }
}

/**
 * Query the Windows scheduled task's registration + run state via
 * `schtasks /Query /TN Chroxy /V /FO LIST` (#6647). Best-effort: returns
 * `{ registered: false }` when the task is absent or schtasks is unavailable.
 *
 * @param {object} [options]
 * @param {(cmd: string, args: string[], opts: object) => string} [options._exec]
 * @param {string} [options._taskName]
 * @returns {{ registered: boolean, status: string|null }}
 */
export function getWindowsTaskStatus(options = {}) {
  const exec = options._exec || execFileSync
  const taskName = options._taskName || WINDOWS_TASK_NAME
  try {
    const out = String(exec('schtasks', ['/Query', '/TN', taskName, '/V', '/FO', 'LIST'], { encoding: 'utf-8' }))
    // The `/V /FO LIST` output has a `Status:  Running|Ready|Disabled` line.
    const m = out.match(/^\s*Status:\s*(.+?)\s*$/mi)
    return { registered: true, status: m ? m[1].trim() : null }
  } catch {
    return { registered: false, status: null }
  }
}

/**
 * Uninstall the Chroxy system daemon.
 * Stops the service if running, removes the service file and state.
 *
 * @param {object} [options]
 * @param {string} [options._stateDir] - Override state directory (testing)
 * @param {boolean} [options._skipUnregister] - Skip launchctl/systemctl/schtasks unregistration (testing)
 * @param {(cmd: string, args: string[], opts: object) => void} [options._exec]
 *   Injectable exec for testing (defaults to execFileSync).
 */
export function uninstallService(options = {}) {
  const stateDir = options._stateDir || defaultConfigDir()
  const state = loadServiceState(stateDir)

  if (!state) {
    throw new Error('Chroxy service is not installed. Nothing to uninstall.')
  }

  // Unregister from system (unless testing)
  if (!options._skipUnregister) {
    const exec = options._exec || execFileSync
    try {
      if (state.platform === 'darwin') {
        exec('launchctl', ['bootout', `gui/${process.getuid()}/${SERVICE_LABEL}`], { stdio: 'ignore' })
      } else if (state.platform === 'win32') {
        exec('schtasks', ['/Delete', '/TN', state.taskName || WINDOWS_TASK_NAME, '/F'], { stdio: 'ignore' })
      } else {
        exec('systemctl', ['--user', 'disable', '--now', 'chroxy.service'], { stdio: 'ignore' })
      }
    } catch {
      // Service may already be stopped/unloaded — continue cleanup
    }
  }

  // Remove service file
  if (existsSync(state.servicePath)) {
    unlinkSync(state.servicePath)
  }

  // Remove the generated wrapper script (#5491)
  const wrapperPath = state.wrapperPath || join(stateDir, WRAPPER_NAME)
  if (existsSync(wrapperPath)) {
    unlinkSync(wrapperPath)
  }

  // Remove state file
  const statePath = join(stateDir, 'service.json')
  if (existsSync(statePath)) {
    unlinkSync(statePath)
  }
}

/**
 * Start the system service.
 * @param {object} [options] - Options
 * @param {string} [options._platform] - Override platform for testing
 * @param {string} [options._stateDir] - Override state directory (for testing)
 * @param {boolean} [options._skipExec] - Skip actual launchctl/systemctl calls (for testing)
 * @param {(cmd: string, args: string[], opts: object) => void} [options._exec]
 *   Injectable exec for testing (defaults to execFileSync).
 * @returns {{ started: boolean, message: string }}
 */
export function startService(options = {}) {
  const plat = options._platform || platform()
  const paths = getServicePaths(plat)
  const stateDir = options._stateDir || defaultConfigDir()
  const exec = options._exec || execFileSync

  const checkRuntime = () => {
    const report = probeServiceRuntime(options)
    if (!report.ok) throw new RuntimeRefusedError(report, 'service')
  }

  if (plat === 'win32') {
    // Run the registered scheduled task now (#6647).
    const taskName = options._taskName || WINDOWS_TASK_NAME
    if (!options._skipExec) {
      checkRuntime()
      exec('schtasks', ['/Run', '/TN', taskName], { stdio: 'pipe' })
    }
    return { started: true, message: 'Service started' }
  }

  if (!options._skipExec) {
    if (paths.type === 'launchd') {
      const state = loadServiceState(stateDir)
      let plistPath
      if (state?.servicePath) {
        if (!existsSync(state.servicePath)) {
          throw new Error(
            `Service file not found at ${state.servicePath}. ` +
            "The service state is stale. Run 'chroxy service install' to reinstall."
          )
        }
        plistPath = state.servicePath
      } else if (existsSync(paths.plistPath)) {
        // Service file exists but state is missing/stale — use the default path
        plistPath = paths.plistPath
      } else {
        throw new Error(
          "Service not installed. Run 'chroxy service install' first."
        )
      }
      checkRuntime()
      bootstrapLaunchd(plistPath, exec)
    } else {
      checkRuntime()
      exec('systemctl', ['--user', 'start', 'chroxy.service'], { stdio: 'pipe' })
    }
  }

  return { started: true, message: 'Service started' }
}

/**
 * Idempotently (re)start a launchd job: bootout any existing instance of the
 * label first, then bootstrap (#5491).
 *
 * launchd refuses to bootstrap a label that is already registered. A stale
 * label left from a prior run makes the first `service start` fail with the
 * opaque `Bootstrap failed: 5: Input/output error`. Booting out first makes
 * start idempotent; if bootstrap still fails with EIO we translate it into an
 * actionable hint instead of surfacing the raw launchd error.
 *
 * @param {string} plistPath - Path to the plist to bootstrap.
 * @param {(cmd: string, args: string[], opts: object) => void} exec - exec impl.
 */
function bootstrapLaunchd(plistPath, exec) {
  const domain = `gui/${process.getuid()}`

  // Bootout a stale label first — failure is fine (label may not be loaded).
  try {
    exec('launchctl', ['bootout', `${domain}/${SERVICE_LABEL}`], { stdio: 'pipe' })
  } catch {
    // Not currently loaded — nothing to bootout.
  }

  try {
    exec('launchctl', ['bootstrap', domain, plistPath], { stdio: 'pipe' })
  } catch (err) {
    const detail = String(err?.stderr || err?.message || '')
    // `Bootstrap failed: 5: Input/output error` — usually a stale/duplicate
    // label or a job still shutting down. Surface an actionable hint (#5491).
    if (/Input\/output error|: 5:/.test(detail)) {
      throw new Error(
        'launchd could not bootstrap the Chroxy service (Bootstrap failed: 5: Input/output error).\n' +
        'This usually means a previous instance is still registered or shutting down. Try:\n' +
        `  launchctl bootout ${domain}/${SERVICE_LABEL}\n` +
        '  chroxy service start\n' +
        "If it persists, reinstall with 'chroxy service uninstall && chroxy service install'."
      )
    }
    throw err
  }
}

/**
 * Stop the system service.
 * @param {object} [options] - Options
 * @param {string} [options._platform] - Override platform for testing
 * @param {boolean} [options._skipExec] - Skip actual launchctl/systemctl calls (for testing)
 * @returns {{ stopped: boolean, message: string }}
 */
export function stopService(options = {}) {
  const plat = options._platform || platform()
  const paths = getServicePaths(plat)
  const exec = options._exec || execFileSync

  if (plat === 'win32') {
    // End the running scheduled task's action (#6647).
    const taskName = options._taskName || WINDOWS_TASK_NAME
    if (!options._skipExec) {
      exec('schtasks', ['/End', '/TN', taskName], { stdio: 'pipe' })
    }
    return { stopped: true, message: 'Service stopped' }
  }

  if (!options._skipExec) {
    if (paths.type === 'launchd') {
      exec('launchctl', ['bootout', `gui/${process.getuid()}/${SERVICE_LABEL}`], { stdio: 'pipe' })
    } else {
      exec('systemctl', ['--user', 'stop', 'chroxy.service'], { stdio: 'pipe' })
    }
  }

  return { stopped: true, message: 'Service stopped' }
}

/**
 * Check if the service is currently running by checking PID file.
 * @param {object} [options]
 * @param {string} [options.configDir] - Override config dir for testing
 * @returns {{ installed: boolean, running: boolean, pid: number|null, stale: boolean, waiting: object|null }}
 */
export function getServiceStatus(options = {}) {
  const configDir = options.configDir || defaultConfigDir()
  const state = loadServiceState(configDir)
  const waiting = readStateLockWaiting(configDir)

  if (!state) {
    return { installed: false, running: false, pid: null, stale: false, waiting }
  }

  const pidFile = join(configDir, 'supervisor.pid')
  if (!existsSync(pidFile)) {
    return { installed: true, running: false, pid: null, stale: false, waiting }
  }

  let pid
  try {
    pid = parseInt(readFileSync(pidFile, 'utf-8').trim(), 10)
  } catch {
    return { installed: true, running: false, pid: null, stale: false, waiting }
  }

  if (isNaN(pid)) {
    return { installed: true, running: false, pid: null, stale: false, waiting }
  }

  // Check if process is alive (signal 0 = check existence only)
  // EPERM means the process exists but we lack permission — still alive
  // ESRCH means the process does not exist
  let alive = false
  try {
    process.kill(pid, 0)
    alive = true
  } catch (err) {
    alive = err.code === 'EPERM'
  }

  const connection = alive && waiting ? readBoundedJson(join(configDir, 'connection.json')) : null
  const serving = connection?.state === 'ok' && connection.value.pid === pid
  return {
    installed: true,
    running: alive,
    pid: alive ? pid : null,
    stale: !alive,
    waiting: serving ? null : waiting,
  }
}

/**
 * Get comprehensive service info for the status command.
 * Includes health endpoint check, connection info, and recent logs.
 * @param {object} [options]
 * @param {string} [options.configDir] - Override config dir for testing
 * @returns {Promise<object>} Full status including health, connection info, etc.
 */
export async function getFullServiceStatus(options = {}) {
  const configDir = options.configDir || defaultConfigDir()
  const status = getServiceStatus({ configDir })
  const result = { ...status }

  // Try to read connection info
  const connFile = join(configDir, 'connection.json')
  if (existsSync(connFile)) {
    try {
      result.connection = JSON.parse(readFileSync(connFile, 'utf-8'))
    } catch {
      // Ignore malformed connection.json
    }
  }

  // If running, try health endpoint
  if (status.running && !status.waiting) {
    try {
      // Parse port: prefer config.json, then connection.json URL, then default (#745)
      let port = 8765
      const configFile = join(configDir, 'config.json')
      if (existsSync(configFile)) {
        try {
          const cfg = JSON.parse(readFileSync(configFile, 'utf-8'))
          if (cfg.port && typeof cfg.port === 'number') port = cfg.port
        } catch {
          // Ignore malformed config.json
        }
      }
      if (port === 8765 && result.connection?.wsUrl) {
        const urlPort = result.connection.wsUrl.match(/:(\d+)/)?.[1]
        if (urlPort) port = parseInt(urlPort, 10)
      }
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(3000),
      })
      result.health = await response.json()
    } catch {
      result.health = null
    }
  }

  // Read recent log lines. #7162: three files carry the daemon's recent
  // activity and NONE alone is sufficient — chroxy.log is written only by
  // the forked server child; the supervisor's lifecycle lines (crash loops,
  // restart backoff) exist only in the stdout capture; and the supervisor's
  // warn/error plus hard-crash traces land only in the stderr capture (the
  // supervisor process has no file log). Merge all three tails by timestamp
  // so a crash-looping daemon's restart lines and last error surface next to
  // the child's last words, and stale files lose to fresher lines naturally.
  const tails = []
  for (const name of ['chroxy.log', 'chroxy-stdout.log', 'chroxy-stderr.log']) {
    const logFile = join(configDir, 'logs', name)
    if (!existsSync(logFile)) continue
    try {
      const lines = readFileSync(logFile, 'utf-8').trimEnd().split('\n').slice(-10)
      let last = 0
      for (const text of lines) {
        if (!text) continue
        // Plain format leads with the ISO stamp; JSON mode carries "ts".
        // Unstamped lines (crash traces, banners) inherit the preceding
        // stamped line's time so multi-line output stays together.
        const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(text)
          || /^\{"ts":"(\d{4}-[^"]+)"/.exec(text)
        if (m) {
          const parsed = Date.parse(m[1])
          if (!Number.isNaN(parsed)) last = parsed
        }
        tails.push({ ts: last, text })
      }
    } catch {
      // Unreadable candidate — surface whatever the other file has
    }
  }
  if (tails.length > 0) {
    // Array.prototype.sort is stable: equal timestamps keep push order.
    tails.sort((a, b) => a.ts - b.ts)
    result.recentLogs = tails.slice(-5).map(t => t.text)
  }

  return result
}
