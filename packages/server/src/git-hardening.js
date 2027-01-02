/**
 * Isolated sessions run no host git; for host sessions these overrides are
 * defence in depth. Dynamic command keys still have a snapshot window between
 * config discovery and subsequent subprocesses in non-isolated sessions.
 * Host-limited trusted gitProxy entries leave GIT_PROXY_COMMAND unset. Local
 * proxy entries are refused at snapshot time; the same snapshot window applies.
 * Repository-local hooks and signing programs do not run on dashboard commits.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { emptyGitHooksDir } from './git-private-dir.js'
import { homedir } from 'node:os'
import { join, isAbsolute, basename, resolve } from 'node:path'
import { promisify } from 'node:util'
import { getGitBinary } from './git-binary.js'
import { assertHostGitAllowed, gitRepositoryLayout, ISOLATED_GIT_ERROR } from './session-isolation.js'

const execFileAsync = promisify(execFile)
const CONFIG_ARGS = ['config', '--list', '--null', '--show-scope', '--includes']
const DIRECT_CONFIG_ARGS = ['config', '--list', '--null', '--show-scope', '--no-includes']
const ALWAYS_ARGS = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'submodule.recurse=false', '-c', 'diff.ignoreSubmodules=all', '-c', 'status.submoduleSummary=false']
const MAX_CONFIG_BYTES = 16 * 1024 * 1024
const LOCAL_SCOPES = new Set(['local', 'worktree'])
const SCOPES = new Set(['system', 'global', 'local', 'worktree', 'command', 'unknown'])
const TRANSPORT_KEY = /^(?:core\.(?:sshcommand|gitproxy|alternaterefscommand)|credential\.(?:.*\.)?helper|remote\..*\.(?:uploadpack|receivepack|vcs))$/i
const PROGRAM_KEY = /^(?:core\.(?:askpass|editor|pager|alternaterefscommand)|sequence\.editor|diff\.external|diff\..*\.(?:textconv|command)|filter\..*\.(?:clean|smudge|process)|merge\..*\.driver|gpg\.(?:.*\.)?program|gpg\.ssh\.defaultkeycommand|gc\.recentobjectshook|interactive\.difffilter|trailer\..*\.(?:cmd|command)|uploadpack\.packobjectshook|(?:difftool|mergetool|browser|man)\..*\.(?:cmd|path)|guitool\..*\.cmd|pager\.[^.]+|sendemail\.(?:cccmd|headercmd|tocmd|smtpserver))$/i
function baseConfig() {
  return { args: [...ALWAYS_ARGS], transportBlockedBy: [], blockedBy: [] }
}

function isRequiredFilter(value) {
  if (value === undefined) return false
  if (value === null) return true
  if (/^[+-]?\d+$/.test(value)) return Number(value) !== 0
  // Invalid boolean values cannot safely authorize an optional filter either.
  return !/^(?:false|no|off|)$/i.test(value)
}

/** Git emits alternating scope and key\nvalue NUL fields. Values may contain newlines. */
export function parseSessionGitConfig(output, namesOutput) {
  if (typeof output !== 'string' || (output && !output.endsWith('\0')) ||
      (namesOutput !== undefined && (typeof namesOutput !== 'string' || (namesOutput && !namesOutput.endsWith('\0'))))) {
    throw new Error('Invalid git config records')
  }
  const fields = output.split('\0')
  if (fields.at(-1) === '') fields.pop()
  const names = namesOutput === undefined ? null : String(namesOutput).split('\0')
  if (names?.at(-1) === '') names.pop()
  if (fields.length % 2 || (names && names.length !== fields.length)) {
    throw new Error('Invalid git config records')
  }
  const records = []
  for (let i = 0; i < fields.length; i += 2) {
    const scope = fields[i]
    const field = fields[i + 1]
    const newline = field.indexOf('\n')
    const key = names ? names[i + 1] : (newline === -1 ? field : field.slice(0, newline))
    if (!SCOPES.has(scope) || (names && names[i] !== scope) ||
        (field !== key && !field.startsWith(`${key}\n`))) {
      throw new Error('Invalid git config records')
    }
    records.push({ scope, key, value: field === key ? null : field.slice(key.length + 1) })
  }
  return records
}

function configFromRecords(records, directRecords, cwd) {
  const result = baseConfig()
  const trusted = new Map()
  const trustedHooks = new Map()
  const trustedProxies = []
  const local = new Map()
  const localScopes = new Map()
  for (const record of records) {
    // Only section and variable names are case-insensitive; subsections are literal.
    const first = record.key.indexOf('.')
    const last = record.key.lastIndexOf('.')
    const key = first === last
      ? record.key.toLowerCase()
      : record.key.slice(0, first).toLowerCase() + record.key.slice(first, last + 1) + record.key.slice(last + 1).toLowerCase()
    if (!LOCAL_SCOPES.has(record.scope)) {
      if (key === 'core.gitproxy') trustedProxies.push(record.value)
      if (/^hook\..*\./i.test(key)) {
        const values = trustedHooks.get(key) || []
        values.push(record.value)
        trustedHooks.set(key, values)
      }
      trusted.set(key, record.value)
      if (key === 'gpg.program' || key === 'gpg.openpgp.program') {
        trusted.set('gpg.program', record.value)
        trusted.set('gpg.openpgp.program', record.value)
      }
      continue
    }
    const subsection = first === last ? '' : key.slice(first + 1, last)
    if (/[=\r\n]/.test(subsection)) {
      result.blockedBy.push(key)
      continue
    }
    local.set(key, record.value)
    localScopes.set(key, record.scope)
  }

  for (const { scope, key } of directRecords) {
    if (LOCAL_SCOPES.has(scope) && /^include(?:if)?\./i.test(key)) result.blockedBy.push(key)
  }

  // Local file remotes remain disabled: lazy fetches may use only trusted network transports.
  result.args.push('-c', 'protocol.allow=never', '-c', 'protocol.file.allow=never')
  const allowedProtocols = new Set(['protocol.https.allow', 'protocol.ssh.allow', 'protocol.git.allow'])
  for (const { key } of records) {
    if (/^protocol\..*\.allow$/i.test(key) && !allowedProtocols.has(key)) result.args.push('-c', `${key}=never`)
  }
  for (const protocol of ['https', 'ssh', 'git']) {
    const value = trusted.get(`protocol.${protocol}.allow`) ?? trusted.get('protocol.allow') ?? 'always'
    result.args.push('-c', `protocol.${protocol}.allow=${value}`)
  }
  result.args.unshift('-c', `core.fsmonitor=${trusted.get('core.fsmonitor') ?? 'false'}`, '-c', 'protocol.ext.allow=never')
  let hooksPath = trusted.get('core.hookspath')
  if (hooksPath === '~' || hooksPath?.startsWith('~/')) hooksPath = join(homedir(), hooksPath.slice(2))
  result.args.push('-c', `core.hooksPath=${hooksPath && isAbsolute(hooksPath) ? hooksPath : emptyGitHooksDir()}`)
  // An empty helper resets the multi-valued helper list before trusted helpers.
  result.args.push('-c', 'credential.helper=')
  for (const { scope, key, value } of records) {
    if (!LOCAL_SCOPES.has(scope) && /^credential\.(?:.*\.)?helper$/i.test(key)) {
      result.args.push('-c', `${key}=${value ?? ''}`)
    }
  }
  if (trusted.has('core.sshcommand')) result.args.push('-c', `core.sshcommand=${trusted.get('core.sshcommand')}`)
  for (const proxy of trustedProxies.length ? trustedProxies : ['']) {
    result.args.push('-c', `core.gitproxy=${proxy ?? ''}`)
  }
  const restoredHooks = new Set()

  for (const key of local.keys()) {
    if (key === 'core.gitproxy') result.blockedBy.push(key)
    if (/^filter\.lfs\./i.test(key)) result.blockedBy.push(key)
    if (/^submodule\..*\.ignore$/i.test(key)) result.args.push('-c', `${key}=all`)
    if (/^lfs\.(?:customtransfer\.|standalonetransferagent$|extension\.)/i.test(key)) result.blockedBy.push(key)
    if (key === 'core.worktree' || (key === 'core.bare' && !/^(?:false|no|off|0)$/i.test(local.get(key) ?? '') &&
        (localScopes.get(key) !== 'local' || !gitRepositoryLayout(cwd)?.linked))) {
      result.blockedBy.push(key)
    }
    if (/^hook\..*\./i.test(key)) {
      const prefix = key.slice(0, key.lastIndexOf('.'))
      if (!restoredHooks.has(prefix)) {
        restoredHooks.add(prefix)
        const command = trusted.get(`${prefix}.command`)
        // Reset events before restoring the complete trusted definition.
        result.args.push('-c', `${prefix}.event=`)
        if (command !== undefined) {
          result.args.push('-c', `${prefix}.command=${command}`, '-c', `${prefix}.enabled=${trusted.get(`${prefix}.enabled`) ?? 'true'}`)
          for (const event of trustedHooks.get(`${prefix}.event`) || []) result.args.push('-c', `${prefix}.event=${event ?? ''}`)
        } else result.args.push('-c', `${prefix}.enabled=false`)
      }
    }
    if (TRANSPORT_KEY.test(key)) {
      result.transportBlockedBy.push(key)
      const remoteProgram = /^remote\..*\.(uploadpack|receivepack|vcs)$/i.exec(key)
      if (remoteProgram) {
        if (remoteProgram[1] === 'vcs') result.blockedBy.push(key)
        else result.args.push('-c', `${key}=${trusted.get(key) ?? (remoteProgram[1] === 'uploadpack' ? 'git-upload-pack' : 'git-receive-pack')}`)
      }
      if (/^credential\..+\.helper$/i.test(key)) {
        result.args.push('-c', `${key}=`)
        for (const record of records) {
          if (!LOCAL_SCOPES.has(record.scope) && record.key === key) result.args.push('-c', `${key}=${record.value ?? ''}`)
        }
      }
    }
    if (PROGRAM_KEY.test(key)) {
      let value = trusted.get(key) ?? ''
      if (!trusted.has(key) && /^gpg\.(?:.*\.)?program$/i.test(key)) {
        const format = key.slice(4, -8).toLowerCase()
        value = format === 'ssh' ? 'ssh-keygen' : format === 'x509' ? 'gpgsm' : 'gpg'
      }
      if (!trusted.has(key) && /^merge\..*\.driver$/i.test(key)) {
        // Use git's text merge semantics, including its conflict exit status.
        const binary = getGitBinary().replaceAll('\\', '/').replaceAll("'", "'\\''")
        value = `'${binary}' merge-file -- %A %O %B`
      }
      if (key === 'gc.recentobjectshook') result.args.push('-c', `${key}=`)
      result.args.push('-c', `${key}=${value}`)
      const filter = /^(filter\..*)\.(?:clean|smudge|process)$/i.exec(key)
      const required = filter && `${filter[1]}.required`
      if (filter && (isRequiredFilter(local.get(required)) || isRequiredFilter(trusted.get(required)))) {
        result.blockedBy.push(key)
      }
    }
  }
  return result
}

/**
 * Build per-operation overrides from repository config and trusted user settings.
 * @returns {Promise<{args: string[], transportBlockedBy: string[], blockedBy: string[]}>}
 */
export async function sessionGitConfigArgs(cwd, { execImpl = execFileAsync, env = process.env } = {}) {
  assertHostGitAllowed(cwd)
  if (execImpl === execFileWithGitConfig) execImpl = execFileAsync
  try {
    const options = { cwd, encoding: 'utf8', timeout: 5000, maxBuffer: MAX_CONFIG_BYTES, env: gitConfigEnv([], env) }
    const readConfig = async (args) => {
      assertHostGitAllowed(cwd)
      return (await execImpl(getGitBinary(), args, options)).stdout
    }
    const output = await readConfig(CONFIG_ARGS)
    // The name-only form disambiguates a newline in a subsection from one in a value.
    const names = await readConfig([...CONFIG_ARGS, '--name-only'])
    const direct = await readConfig(DIRECT_CONFIG_ARGS)
    const directNames = await readConfig([...DIRECT_CONFIG_ARGS, '--name-only'])
    return configFromRecords(parseSessionGitConfig(output, names), parseSessionGitConfig(direct, directNames), cwd)
  } catch (err) {
    if (err.message.startsWith(ISOLATED_GIT_ERROR)) throw err
    throw new Error('Git config could not be read safely; daemon git operations are disabled for this repository')
  }
}

export function sessionGitConfigArgsSync(cwd, { env = process.env } = {}) {
  assertHostGitAllowed(cwd)
  try {
    const options = { cwd, encoding: 'utf8', timeout: 5000, maxBuffer: MAX_CONFIG_BYTES, stdio: 'pipe', env: gitConfigEnv([], env) }
    const output = execFileSync(getGitBinary(), CONFIG_ARGS, options)
    const names = execFileSync(getGitBinary(), [...CONFIG_ARGS, '--name-only'], options)
    const direct = execFileSync(getGitBinary(), DIRECT_CONFIG_ARGS, options)
    const directNames = execFileSync(getGitBinary(), [...DIRECT_CONFIG_ARGS, '--name-only'], options)
    return configFromRecords(parseSessionGitConfig(output, names), parseSessionGitConfig(direct, directNames), cwd)
  } catch (cause) {
    throw new Error('Git config could not be read safely; daemon git operations are disabled for this repository', { cause })
  }
}

/** Refuse all operations for unrepresentable keys, and transport for local transport programs. */
export function assertSessionGitConfig(config, { transport = false } = {}) {
  if (config.blockedBy.length) {
    throw new Error('This repository\'s local git config contains an unsupported subsection, include, program or repository layout setting; daemon git operations are disabled for it')
  }
  if (transport && config.transportBlockedBy.length) {
    throw new Error(`This repository's local git config sets ${config.transportBlockedBy.join(', ')}; push from the dashboard is disabled for it`)
  }
}

/** Production runner; injected exec seams in callers replace this whole runner. */
export async function execFileWithGitConfig(file, args, options = {}, beforeSpawn) {
  const isGit = file === 'git' || file === getGitBinary()
  const isGh = /^gh(?:\.exe)?$/i.test(basename(file))
  if (!isGit && (!isGh || !options.cwd)) return execFileAsync(file, args, options)
  const cwd = isGit ? gitCwd(args, options) : options.cwd
  if (isGit) assertGitOperationAllowed(args, cwd)
  const config = await sessionGitConfigArgs(cwd, { env: options.env })
  assertSessionGitConfig(config)
  assertHostGitAllowed(cwd)
  if (isGit) assertGitOperationAllowed(args, cwd)
  // Synchronous admission hook: after async preparation, immediately before spawn.
  beforeSpawn?.()
  return execFileAsync(file, isGit ? [...config.args, ...args] : args, { ...options, env: gitConfigEnv(config.args, options.env) })
}

export function execFileWithGitConfigSync(file, args, options = {}) {
  const cwd = gitCwd(args, options)
  assertGitOperationAllowed(args, cwd)
  const config = sessionGitConfigArgsSync(cwd, { env: options.env })
  assertSessionGitConfig(config)
  return execFileSync(file, [...config.args, ...args], { ...options, env: gitConfigEnv(config.args, options.env) })
}

export function spawnWithGitConfigSync(file, args, options = {}) {
  assertGitOperationAllowed(args, gitCwd(args, options))
  const config = sessionGitConfigArgsSync(gitCwd(args, options), { env: options.env })
  assertSessionGitConfig(config)
  return spawnSync(file, [...config.args, ...args], { ...options, env: gitConfigEnv(config.args, options.env) })
}

function gitCwd(args, options) {
  let cwd = options.cwd || process.cwd()
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-C') cwd = resolve(cwd, args[++i])
    else if (args[i] === '-c' || args[i] === '--config-env') i++
    else if (!args[i].startsWith('-')) break
  }
  return cwd
}

function assertGitOperationAllowed(args, cwd) {
  assertHostGitAllowed(cwd)
  let i = 0
  for (; i < args.length; i++) {
    if (['-C', '-c', '--config-env'].includes(args[i])) i++
    else if (!args[i].startsWith('-')) break
  }
  if (args[i] !== 'worktree') return
  // Check every operand, including destinations outside the source repository.
  // Option values and commit names are harmless extra directory checks here.
  for (const operand of args.slice(i + 2)) {
    if (!operand.startsWith('-')) assertHostGitAllowed(resolve(cwd, operand))
  }
}

/** Carry the same command-scope pins into git subprocesses started by gh. */
export function gitConfigEnv(args, base = process.env) {
  const env = { ...base, GIT_PROTOCOL_FROM_USER: '0' }
  const pins = new Map()
  const proxies = []
  for (let i = 0; i < args.length; i += 2) {
    const separator = args[i + 1].indexOf('=')
    pins.set(args[i + 1].slice(0, separator).toLowerCase(), args[i + 1].slice(separator + 1))
    if (args[i + 1].slice(0, separator).toLowerCase() === 'core.gitproxy') proxies.push(args[i + 1].slice(separator + 1))
  }
  // These environment settings take precedence over repository configuration.
  // Let git select among host-limited or multiple trusted proxy entries.
  if (proxies.length > 1 || proxies.some(value => /\sfor\s/.test(value))) delete env.GIT_PROXY_COMMAND
  else env.GIT_PROXY_COMMAND = proxies[0] === 'none' ? '' : (proxies[0] ?? '')
  const quotedSsh = env.GIT_SSH === undefined ? undefined : `'${env.GIT_SSH.replaceAll("'", "'\\''")}'`
  env.GIT_SSH_COMMAND = base.GIT_SSH_COMMAND ?? pins.get('core.sshcommand') ?? quotedSsh ?? 'ssh'
  // An inherited allow-list can narrow transports, including trusted denials.
  if (base.GIT_ALLOW_PROTOCOL !== undefined) {
    env.GIT_ALLOW_PROTOCOL = base.GIT_ALLOW_PROTOCOL.split(':').filter(protocol =>
      ['https', 'ssh', 'git'].includes(protocol) && (pins.get(`protocol.${protocol}.allow`) ?? 'always') === 'always').join(':')
  }
  let count = Number.parseInt(env.GIT_CONFIG_COUNT, 10) || 0
  for (let i = 0; i < args.length; i += 2) {
    const separator = args[i + 1].indexOf('=')
    env[`GIT_CONFIG_KEY_${count}`] = args[i + 1].slice(0, separator)
    env[`GIT_CONFIG_VALUE_${count}`] = args[i + 1].slice(separator + 1)
    count++
  }
  env.GIT_CONFIG_COUNT = String(count)
  return env
}
