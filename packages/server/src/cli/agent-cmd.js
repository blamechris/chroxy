/**
 * chroxy agent — manage agent principals (agent-principals.md section 3).
 *
 *   chroxy agent grant --label <label> --scope observe (--session <id> | --cwd <root>) [--days 1-7]
 *   chroxy agent check --token-file <path> [--port <port>] [--json]
 *   chroxy agent list
 *   chroxy agent log [label-or-principalId] [--limit <count>] [--json]
 *   chroxy agent revoke <label-or-principalId>
 *   chroxy agent disable --all | --label <label>
 *   chroxy agent enable --all | --label <label>
 *
 * `list`, `revoke`, `disable` and `enable` ASK THE RUNNING DAEMON over the strict-primary, loopback-only
 * `principal_admin_*` WebSocket types, with the primary token from connection.json,
 * exactly as `chroxy agent-control` reaches it. The CLI never reads or writes the
 * principal store: the daemon process is the only writer, so daemon and CLI cannot race.
 *
 * `grant` requires an interactive owner confirmation. `check` uses only the
 * principal token file and never resolves the owner's credential.
 */
import { createInterface } from 'node:readline/promises'
import { resolve } from 'node:path'
import { configFile, readGateConfig } from './shared.js'
import { resolveFileLoggingConfig } from '../logger.js'
import { LIVENESS_UNVERIFIED_MESSAGE } from './connection-state.js'
import { readPrincipalAuditLog, printableAuditField, PRINCIPAL_LOG_DEFAULT_LIMIT, PRINCIPAL_LOG_MAX_LIMIT } from '../principal-audit-reader.js'
import { resolvePrincipalCheckConnection } from './principal-check-connection.js'
import { shownPrincipalValue, validatePrincipalDisplay } from '../principal-display.js'

const out = (s) => process.stdout.write(`${s}\n`)
const err = (s) => process.stderr.write(`${s}\n`)
const noSignedInServer = 'No Chroxy server with sign-in was found. If one runs without sign-in, agent limits do not apply there.'

/** Connect to the local daemon as the primary client; resolves a `{ request, close }` pair. */
async function connectToLocalDaemon(deps = {}) {
  const resolveLocalConnection = deps.resolveLocalConnection || (await import('../agent-control/local-connection.js')).resolveLocalConnection
  const conn = resolveLocalConnection()
  // #9074/#9229: report the resolver's reason as it is. Every refusal happens before a
  // credential-bearing connection is returned, so no token is used on any of them.
  if (!conn.ok) return { ok: false, reason: conn.reason }
  if (!conn.token) return { ok: false, reason: 'no_token' }
  const { AgentControlClient } = deps.AgentControlClient ? { AgentControlClient: deps.AgentControlClient } : await import('../agent-control/client.js')
  const client = new AgentControlClient({ url: conn.url, token: conn.token, silent: true, deviceName: 'chroxy-agent-cli' })
  try {
    await client.connect()
  } catch (e) {
    return { ok: false, reason: 'unavailable', message: e?.message || 'connect failed' }
  }
  return {
    ok: true,
    request: (type, fields, onSent) => client.request(type, fields, { replyType: 'principal_admin_result', onSent }),
    close: () => client.close(),
  }
}

function reportConnectFailure(result) {
  switch (result.reason) {
    case 'not_running': err('Chroxy server is not running. Start it with `chroxy start`.'); break
    case 'liveness_unverified': err(LIVENESS_UNVERIFIED_MESSAGE); break
    case 'no_token': err('Server is running without an auth token: agent management is unavailable.'); break
    default: err(`Could not reach the daemon: ${result.message || result.reason}`)
  }
}

async function ask(type, fields, deps) {
  const conn = await (deps.connect || connectToLocalDaemon)(deps)
  if (!conn.ok) return { ok: false, transport: true, ...conn }
  let requestSent = false
  try {
    return { ok: true, reply: await conn.request(type, fields, () => { requestSent = true }) }
  } catch (e) {
    return { ok: false, transport: true, requestSent, reason: 'unavailable', message: e?.message || 'request failed' }
  } finally {
    try { await conn.close() } catch { /* already closed */ }
  }
}

function formatWhen(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toLocaleString(undefined, { timeZoneName: 'short' }) : '-'
}

function jsonPrincipal(principal) {
  return Object.fromEntries(Object.entries(principal).map(([key, value]) => [key,
    ['createdAt', 'expiresAt', 'revokedAt'].includes(key) && Number.isFinite(value) ? new Date(value).toISOString() : value,
  ]))
}

const repeated = value => value === undefined ? [] : Array.isArray(value) ? value : [value]
const collect = (value, previous) => [...previous, value]

const refusalMessages = {
  AUTH_DISABLED: 'This server runs without sign-in. Agent limits do not apply here.',
  auth_disabled: 'This server runs without sign-in. Agent limits do not apply here.',
  agents_off: 'Agent sign-ins are turned off.',
  AGENTS_OFF: 'Agent sign-ins are turned off.',
  AGENTS_DISABLED: 'Agent sign-ins are turned off for every agent or for this label.',
  expired: 'This agent sign-in has expired.',
  EXPIRED: 'This agent sign-in has expired.',
  audit_unavailable: 'Activity cannot be recorded. The request was refused.',
  AUDIT_UNAVAILABLE: 'Activity cannot be recorded. The request was refused.',
  too_many_connections: 'This agent has too many open connections.',
  connection_limit: 'This agent has too many open connections.',
  rate_limited: 'Agent sign-in attempts are temporarily limited. Try again later.',
  PRINCIPAL_CONNECTION_LIMIT: 'This agent has too many open connections.',
  STORE_WRITE_FAILED: 'The sign-in could not be confirmed on disk.',
  STORE_FULL: 'The agent sign-in store is full. Wait for old sign-ins to be cleaned up, or name fewer sessions or folders.',
  NOT_AUTHORIZED: 'Managing agent sign-ins requires the owner token from this machine.',
  UNAVAILABLE: 'The agent sign-in store is unavailable on this server.',
  GRANT_FAILED: 'The sign-in request could not be validated.',
  BAD_LABEL: 'Use a label with 1 to 32 lowercase letters, digits, underscores or hyphens.',
  BAD_ENTRY: 'The sign-in entry is invalid.',
  BAD_CONSTRAINTS: 'Name at least one valid session id or folder, with at most 64 of each.',
  BAD_TTL: 'The sign-in lifetime must be a positive duration.',
  TTL_TOO_LONG: 'The sign-in lifetime cannot exceed 7 days.',
  ID_IN_USE: 'That sign-in identity already exists.',
  INVALID_DISPLAY_CHARACTERS: 'Folders, session ids and the Chroxy configuration path must not contain control or invisible characters, or names that start or end with a space.',
  SESSION_NOT_FOUND: 'A named session does not exist. Check its id and try again.',
  TOKEN_FILE_MISSING: 'The token file is missing.',
  TOKEN_FILE_UNREADABLE: 'The token file cannot be read safely.',
  TOKEN_FILE_CHANGED: 'The token file changed. Check the agents folder before trying again.',
  STORE_INVALID: 'The agent sign-in store is damaged or cannot be trusted.',
  store_invalid: 'The agent sign-in store is damaged or cannot be trusted.',
  DUPLICATE_LABEL: 'A live or overlapping agent sign-in already has this label.',
  LABEL_IN_USE: 'A live or overlapping agent sign-in already has this label.',
  TOKEN_FILE_EXISTS: 'The token file already exists and cannot be replaced.',
  TOKEN_FILE_INVALID: 'The existing token file is not a trusted Chroxy token file.',
  BAD_SCOPE: 'Only Watch (observe) sign-ins can be created.',
  FOLDER_MISSING: 'A requested folder is missing.',
  CONFIG_FOLDER_MISSING: 'The Chroxy configuration folder is missing or cannot be read.',
  FOLDER_CHANGED: 'A folder changed while you were confirming. Nothing was created. Run the command again.',
  FOLDER_NOT_DIRECTORY: 'A requested folder is not a directory.',
  FOLDER_TOO_BROAD: 'A folder cannot be the filesystem root, the home folder or a parent of the home folder.',
  FOLDER_CONFIG: 'A folder cannot be, contain or be inside Chroxy configuration.',
  BAD_FOLDERS: 'Name valid folders for this sign-in.',
  BAD_FOLDER: 'A requested folder is invalid.',
  TOKEN_FILE_IN_USE: 'This token file belongs to a live agent sign-in.',
  TOKEN_FILE_PERMISSIONS: 'The token file permissions are unsafe. It must be owner-only (0600).',
  TOKEN_FILE_UNSAFE: 'The token file is unsafe. Links and nonregular files are refused.',
  TOKEN_FILE_WRITE_FAILED: 'The token file could not be written. No sign-in was created.',
  TOKEN_DIRECTORY_UNSAFE: 'The agent token folder is unsafe. It must be an owner-only folder owned by this user.',
  WINDOWS_UNSUPPORTED: 'Creating agent sign-ins is not supported on Windows.',
}

function refusedMessage(code) {
  return refusalMessages[code] || (/^E[A-Z0-9]+$/.test(code)
    ? `The sign-in request could not access its files. Check folder permissions and available disk space. (${code})`
    : 'Agent sign-in request refused.')
}

export async function runAgentGrant(options = {}, deps = {}) {
  const w = deps.out || out
  const e = deps.err || err
  const refuse = (reason, message) => { e(message); return { ok: false, refused: true, reason } }
  if ((deps.platform || process.platform) === 'win32') return refuse('unsupported_platform', 'Creating agent sign-ins is not supported on Windows.')
  if (options.scope !== 'observe') return refuse('scope_not_enabled', 'Only Watch (--scope observe) can be granted. Work, Message and Decline are unavailable.')
  if (typeof options.label !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(options.label)) return refuse('bad_label', 'Use a label with 1 to 32 lowercase letters, digits, underscores or hyphens.')
  const rawDays = options.days ?? 7
  const days = /^\d+$/.test(String(rawDays)) ? Number(rawDays) : NaN
  if (!Number.isSafeInteger(days) || days < 1 || days > 7) return refuse('bad_days', 'Days must be an integer from 1 to 7.')
  const sessionIds = repeated(options.session)
  if (sessionIds.length > 64 || repeated(options.cwd).length > 64) return refuse('bad_args', 'Name at most 64 folders and 64 sessions.')
  if (sessionIds.some(id => typeof id !== 'string' || !id || id.length > 128)) return refuse('bad_args', 'Each session id must be a nonempty string of at most 128 characters.')
  if (!repeated(options.cwd).length && !sessionIds.length) return refuse('bad_args', 'Name at least one --cwd folder or --session id.')
  if (options.yes !== undefined || options.ttl !== undefined) return refuse('bad_args', 'Use --days and confirm the label in a terminal. Automatic confirmation is unavailable.')
  try { for (const id of sessionIds) validatePrincipalDisplay(id) } catch (error) { return refuse(error.code, refusedMessage(error.code)) }
  const input = deps.stdin || process.stdin
  const output = deps.stdout || process.stdout
  if (!input.isTTY || !output.isTTY) return refuse('interactive_required', 'Creating an agent sign-in requires an interactive terminal and typing its label.')
  const { validatePrincipalFolders } = await import('../principal-token-file.js')
  let cwdRoots
  try { cwdRoots = validatePrincipalFolders(repeated(options.cwd), { configDir: deps.configDir, homeDir: deps.homeDir }) } catch (error) {
    return refuse(error.code || 'invalid_folder', refusalMessages[error.code] || 'Folder refused: it must exist, be a folder, and exclude the home folder, its parents and Chroxy configuration.')
  }
  const ttlMs = days * 86400000
  w(`New agent sign-in: ${options.label}\nLevel: Watch (observe)\nFolders:`)
  for (const root of cwdRoots) w(`  ${root}`)
  w(`Sessions: ${sessionIds.length ? sessionIds.join(', ') : '(folders only)'}`)
  w(`Ends: ${formatWhen((deps.now || Date.now)() + ttlMs)}`)
  w('It can read those sessions\' replies and tool results, which can include file contents.')
  w('It limits an agent that follows the rules, and does not stop a program running as this user.')
  let confirmed
  try {
    if (deps.confirmLabel) confirmed = await deps.confirmLabel(options.label)
    else {
      const prompt = createInterface({ input, output })
      try { confirmed = await prompt.question(`Type ${options.label} to create this sign-in: `) } finally { prompt.close() }
    }
  } catch { return refuse('cancelled', 'Agent sign-in creation cancelled.') }
  if (confirmed !== options.label) return refuse('confirmation_mismatch', 'Label did not match. No agent sign-in was created.')
  const result = await ask('principal_admin_grant', { label: options.label, scope: 'observe', cwdRoots, sessionIds: [...new Set(sessionIds)], ttlMs }, deps)
  if (!result.ok) {
    e(result.reason === 'no_token' ? refusalMessages.AUTH_DISABLED : result.requestSent ? 'The outcome is unconfirmed; check agent list before trying again.' : result.reason === 'not_running' ? noSignedInServer : 'Could not reach the local Chroxy server. No grant request was sent.')
    return { ok: false, reason: result.reason }
  }
  const reply = result.reply
  if (reply.ok !== true) {
    const reason = reply.code === 'SESSION_NOT_FOUND' && typeof reply.message === 'string' ? printableAuditField(reply.message) : refusedMessage(reply.code)
    const cleanup = reply.tokenFileRemoval === 'failed'
      ? ` The token file remains or could not be checked. Delete ${options.label}.token from the agents folder.` : ''
    const later = cleanup || reply.code === 'STORE_WRITE_FAILED' ? ' If the label still shows in chroxy agent list after a server restart, revoke it.' : ''
    return refuse(reply.code || 'refused', reason + cleanup + later)
  }
  if (typeof reply.tokenFile !== 'string' || !Number.isFinite(reply.expiresAt) || !Array.isArray(reply.cwdRoots)) return refuse('invalid_reply', 'The server did not confirm a token file and folders. Check agent list before trying again.')
  try { for (const path of [reply.tokenFile, ...reply.cwdRoots]) validatePrincipalDisplay(path) } catch { return refuse('invalid_reply', 'The server returned paths that cannot be shown safely. Check agent list and revoke this sign-in.') }
  const { tokenFile } = reply
  w(`Token file: ${tokenFile}`)
  w('Granted folders:')
  for (const root of reply.cwdRoots) w(`  ${root}`)
  w(`Ends: ${formatWhen(reply.expiresAt)}`)
  w(`Check this sign-in: chroxy agent check --token-file '${tokenFile.replaceAll("'", "'\\''")}'`)
  return { ok: true, tokenFile: reply.tokenFile, expiresAt: reply.expiresAt }
}

/** Authenticate only with the supplied principal file, then read its smallest roster. */
export async function runAgentCheck(options = {}, deps = {}) {
  const w = deps.out || out
  const e = deps.err || err
  const fail = (reason, message) => { e(message); return { ok: false, reason } }
  if (typeof options.tokenFile !== 'string' || !options.tokenFile) return fail('bad_args', 'Name the agent token file with --token-file <path>.')
  const { readPrincipalTokenFile } = await import('../principal-token-file.js')
  const credential = readPrincipalTokenFile(resolve(options.tokenFile))
  if (!credential.ok) {
    const message = credential.code === 'TOKEN_FILE_MISSING' ? 'Agent token file is missing.'
      : credential.code === 'TOKEN_FILE_PERMISSIONS' ? 'Agent token file is too open. Set its permissions to 0600.'
        : 'This is not a trusted Chroxy agent token file. Use its original owner-only regular file; links are refused.'
    return fail(credential.code || 'invalid_token_file', message)
  }
  const target = resolvePrincipalCheckConnection(options, deps)
  if (!target.ok) return fail(target.reason, target.reason === 'liveness_unverified' ? LIVENESS_UNVERIFIED_MESSAGE
    : target.reason === 'bad_port' ? 'Port must be an integer from 1 to 65535.'
      : target.reason === 'missing_port' ? 'No local port was recorded. Supply --port <port>.' : noSignedInServer)
  const { AgentControlClient } = deps.AgentControlClient ? { AgentControlClient: deps.AgentControlClient } : await import('../agent-control/client.js')
  let client
  try {
    client = new AgentControlClient({ url: target.url, token: credential.token, silent: true, readOnly: true, deviceName: 'chroxy-agent-check' })
    await client.connect()
    const reply = await client.request('principal_sessions_snapshot', {}, { replyType: 'principal_sessions_snapshot_result', acceptError: true })
    if (reply.type === 'error' || reply.type === 'session_error' || reply.ok === false) return fail(reply.code || 'refused', refusedMessage(reply.code))
    if (!reply.principal || reply.principal.scope !== 'observe' || !Array.isArray(reply.sessions)) return fail('invalid_reply', 'The server did not confirm a Watch sign-in. Agent limits could not be verified.')
    // Project metadata only and redact even if a server echoes a credential in it.
    const clean = value => JSON.parse(JSON.stringify(value).replaceAll(credential.token, '[redacted]'))
    const p = reply.principal
    const principal = clean({ principalId: p.principalId, label: p.label, scope: p.scope, tier: p.tier, constraints: p.constraints, expiresAt: p.expiresAt })
    const sessions = clean(reply.sessions)
    const truncated = reply.truncated === true
    if (options.json) w(JSON.stringify({ principal: jsonPrincipal(principal), sessions, truncated }, null, 2))
    else {
      w(`Agent sign-in: ${printableAuditField(principal.label)}\nLevel: Watch (observe)\nEnds: ${formatWhen(principal.expiresAt)}\nFolders:`)
      for (const root of principal.constraints?.cwdRoots || []) w(`  ${shownPrincipalValue(root)}`)
      w(`Granted sessions: ${(principal.constraints?.sessionIds || []).map(shownPrincipalValue).join(', ') || '(folders only)'}`)
      w(`Visible sessions: ${sessions.length}${truncated ? ' (more exist)' : ''}`)
      for (const s of sessions) w(`  ${shownPrincipalValue(s.sessionId || s.id)}${s.name ? `  ${printableAuditField(s.name)}` : ''}`)
    }
    return { ok: true, principal, sessions, truncated }
  } catch (error) {
    if (error?.code === 'AUTH_FAILED') {
      // Auth normally refuses opaquely; use only fixed reasons if supplied.
      for (const reason of ['connection_limit', 'audit_unavailable', 'rate_limited', 'agents_off', 'expired', 'auth_disabled']) {
        if (error.message === `daemon rejected authentication: ${reason}`) return fail(reason, refusedMessage(reason))
      }
      return fail('refused', 'Agent sign-in refused. It may be expired, revoked or turned off.')
    }
    return fail('unavailable', 'Could not reach the local Chroxy server or complete the check.')
  } finally { try { await client?.close() } catch { /* closed */ } }
}

export async function runAgentList(options = {}, deps = {}) {
  const w = deps.out || out
  const e = deps.err || err
  const result = await ask('principal_admin_list', {}, deps)
  if (!result.ok) { reportConnectFailure(result); return result }
  const reply = result.reply
  if (reply.ok !== true) { e(`Request refused: ${reply.message || reply.code}`); return { ok: false, reply } }
  if (options.json) { w(JSON.stringify(reply.principals.map(jsonPrincipal), null, 2)); return { ok: true, reply } }
  if (reply.health && reply.health.ok !== true) {
    e(`Principal store is not trusted, every principal is refused: ${reply.health.reason}`)
    return { ok: false, reply, reason: 'store_invalid' }
  }
  if (reply.principals.length === 0) { w('No agent principals.'); return { ok: true, reply } }
  w(`${reply.principals.length} agent principal(s):`)
  for (const p of reply.principals) {
    w(`  ${p.label}  id=${p.principalId}  scope=${p.scope}  state=${p.state}  expires=${formatWhen(p.expiresAt)}`)
  }
  return { ok: true, reply }
}

function quoteAuditValue(value) {
  return typeof value === 'string' && /[\s"'=]/u.test(value) ? JSON.stringify(value) : String(value)
}

/** Read the local audit files without a daemon connection or credential-store access. */
export async function runAgentLog(label, options = {}, deps = {}) {
  const w = deps.out || out
  const e = deps.err || err
  const raw = options.limit ?? PRINCIPAL_LOG_DEFAULT_LIMIT
  const limit = typeof raw === 'number' ? raw : /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PRINCIPAL_LOG_MAX_LIMIT) {
    e(`Limit must be an integer from 1 to ${PRINCIPAL_LOG_MAX_LIMIT}.`)
    return { ok: false, reason: 'bad_args' }
  }
  let result
  let settings
  try {
    const config = (deps.readConfig || readGateConfig)(configFile())
    settings = resolveFileLoggingConfig(config)
    if (deps.logDir) settings.logDir = deps.logDir
    result = await readPrincipalAuditLog({ label, limit, logDir: settings.logDir })
  } catch (error) {
    e(`Could not read agent audit log: ${printableAuditField(error.message)}`)
    return { ok: false, reason: 'unavailable' }
  }
  if (result.matchedPrincipalId) e('Disable and enable by label are listed under the label.')
  if (result.skippedLines > 0) e(`Skipped ${result.skippedLines} unreadable audit lines.`)
  if (result.records.length === 0) {
    const folder = printableAuditField(settings.logDir)
    const message = !settings.enabled ? `File logging is off; log folder: ${folder}.`
      : !result.hasLogFiles ? `No log file yet in ${folder}.`
        : label !== undefined ? `No records for ${JSON.stringify(printableAuditField(label))} in ${folder}.`
          : `No records at all in ${folder}.`
    if (options.json) e(message)
    else w(message)
  }
  if (options.json) w(JSON.stringify(result.records, null, 2))
  else for (const record of result.records) {
    const fields = Object.entries(record).filter(([key]) => key !== 'ts' && key !== 'kind' && key !== 'label')
    w(`${quoteAuditValue(record.ts || '-')} ${quoteAuditValue(record.label || '(unknown)')} ${record.kind} ${fields.map(([key, value]) => `${key}=${quoteAuditValue(value)}`).join(' ')}`)
  }
  return { ok: true, ...result }
}

export async function runAgentRevoke(target, _options = {}, deps = {}) {
  const w = deps.out || out
  const e = deps.err || err
  if (typeof target !== 'string' || target.length === 0) {
    e('Name the principal to revoke: a label or a principal id (see: chroxy agent list).')
    return { ok: false, reason: 'bad_args' }
  }
  // A label never contains an uppercase letter or a dot, and an id may; the daemon
  // resolves a label among live grants and an id exactly, so ask with both selectors
  // off one word: id first, then label.
  let result = await ask('principal_admin_revoke', { principalId: target }, deps)
  if (result.ok && result.reply?.code === 'NOT_FOUND') result = await ask('principal_admin_revoke', { label: target }, deps)
  if (!result.ok) { reportConnectFailure(result); return result }
  const reply = result.reply
  if (reply.ok !== true) { e(`Revoke refused: ${reply.message || reply.code}`); return { ok: false, reply } }
  if (reply.tokenFileRemoved === false) e('The sign-in was revoked, but its token file could not be removed. Check the agents folder.')
  else if (reply.tokenFileRemoval === 'removed') w('Token file removed.')
  else if (reply.tokenFileRemoval === 'absent') w('No token file for this sign-in needed removal.')
  if (reply.durable === false) {
    e(`${reply.message || 'Revoked, but NOT durable: revoke again once the principal store is writable.'}`)
    return { ok: false, reply, reason: 'not_durable' }
  }
  w(`Revoked ${reply.principalId}${reply.alreadyRevoked ? ' (it was already revoked)' : ''}. Its connections are closed.`)
  return { ok: true, reply }
}

/** `--all` xor `--label <label>`. Returns the request fields or null. */
function switchFields(options) {
  const hasAll = options?.all === true
  const hasLabel = typeof options?.label === 'string' && options.label.length > 0
  if (hasAll === hasLabel) return null
  return hasAll ? { all: true } : { label: options.label }
}

function describeSwitch(fields) {
  return fields.all === true ? 'every agent principal' : `agent principals labelled ${fields.label}`
}

/**
 * `chroxy agent disable --all | --label <label>`: the persistent kill switch. The daemon
 * flips it in memory, persists it, then acknowledges; the exit status is non-zero when the
 * switch could not be confirmed durable (it is still ON in the running daemon).
 */
export async function runAgentDisable(options = {}, deps = {}) {
  const w = deps.out || out
  const e = deps.err || err
  const fields = switchFields(options)
  if (fields === null) {
    e('Name what to disable: --all, or --label <label> (not both).')
    return { ok: false, reason: 'bad_args' }
  }
  const result = await ask('principal_admin_disable', fields, deps)
  if (!result.ok) { reportConnectFailure(result); return result }
  const reply = result.reply
  if (reply.ok !== true) { e(`Disable refused: ${reply.message || reply.code}`); return { ok: false, reply } }
  if (reply.durable === false) {
    e(`${reply.message || 'Disabled, but NOT durable: disable again once the config directory is writable.'}`)
    return { ok: false, reply, reason: 'not_durable' }
  }
  w(`Disabled ${describeSwitch(fields)} (durable). Their connections are closed; re-enable with: chroxy agent enable ${fields.all ? '--all' : `--label ${fields.label}`}`)
  return { ok: true, reply }
}

/** `chroxy agent enable --all | --label <label>`: explicit re-enable; never automatic. */
export async function runAgentEnable(options = {}, deps = {}) {
  const w = deps.out || out
  const e = deps.err || err
  const fields = switchFields(options)
  if (fields === null) {
    e('Name what to enable: --all, or --label <label> (not both).')
    return { ok: false, reason: 'bad_args' }
  }
  const result = await ask('principal_admin_enable', fields, deps)
  if (!result.ok) { reportConnectFailure(result); return result }
  const reply = result.reply
  if (reply.ok !== true) { e(`Enable refused: ${reply.message || reply.code}`); return { ok: false, reply } }
  if (reply.durable === false) {
    e(`${reply.message || 'Enabled, but NOT durable.'}`)
    return { ok: false, reply, reason: 'not_durable' }
  }
  w(`Enabled ${describeSwitch(fields)} (durable).`)
  return { ok: true, reply }
}

export function registerAgentCommand(program) {
  const agent = program.command('agent').description('Manage agent principals: scoped, revocable credentials for a supervisor agent (agent-principals.md)')

  agent
    .command('grant')
    .description('Create a Watch sign-in after interactive label confirmation')
    .option('--label <label>', 'Operator label, ^[a-z0-9_-]{1,32}$')
    .option('--scope <tier>', 'Only observe (Watch) is available')
    .option('--session <id>', 'Grant a session id; repeat for more sessions', collect, [])
    .option('--cwd <root>', 'Grant a folder; repeat for more folders', collect, [])
    .option('--days <days>', 'Lifetime, 1 to 7 days (default 7)', '7')
    .action(async (options) => {
      const r = await runAgentGrant(options)
      if (!r.ok) process.exitCode = 1
    })

  agent
    .command('check')
    .description('Check a Watch sign-in using only its token file')
    .requiredOption('--token-file <path>', 'Owner-only Chroxy agent token file')
    .option('--port <port>', 'Local server port, without reading connection metadata')
    .option('--json', 'Output machine-readable JSON')
    .action(async (options) => {
      const r = await runAgentCheck(options)
      if (!r.ok) process.exitCode = 1
    })

  agent
    .command('log [label-or-principalId]')
    .description('Read local agent audit records, newest last (also works with the daemon stopped)')
    .option('--limit <count>', `Number of records, 1–${PRINCIPAL_LOG_MAX_LIMIT}`, String(PRINCIPAL_LOG_DEFAULT_LIMIT))
    .option('--json', 'Output machine-readable JSON')
    .action(async (label, options) => {
      const r = await runAgentLog(label, options)
      if (!r.ok) process.exitCode = 1
    })

  agent
    .command('list')
    .description('List agent principals and their state')
    .option('--json', 'Output machine-readable JSON')
    .action(async (options) => {
      const r = await runAgentList(options)
      if (!r.ok) process.exitCode = 1
    })

  agent
    .command('revoke <principal>')
    .description('Revoke a principal by label or principal id, and close its connections')
    .action(async (principal, options) => {
      const r = await runAgentRevoke(principal, options)
      if (!r.ok) process.exitCode = 1
    })

  agent
    .command('disable')
    .description('Kill switch: disable every agent principal (--all) or one label (--label), persistently, and close their connections')
    .option('--all', 'Disable every agent principal')
    .option('--label <label>', 'Disable the principals carrying this label')
    .action(async (options) => {
      const r = await runAgentDisable(options)
      if (!r.ok) process.exitCode = 1
    })

  agent
    .command('enable')
    .description('Re-enable disabled agent principals (--all or --label); never automatic')
    .option('--all', 'Re-enable every agent principal')
    .option('--label <label>', 'Re-enable the principals carrying this label')
    .action(async (options) => {
      const r = await runAgentEnable(options)
      if (!r.ok) process.exitCode = 1
    })
}
