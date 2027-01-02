/** Watch connections reuse the sign-in CLI's credential reader and local address lookup. */
import { resolve } from 'node:path'
import { readPrincipalTokenFile } from '../principal-token-file.js'
import { resolvePrincipalCheckConnection } from '../cli/principal-check-connection.js'
import { principalConnectionMessage, principalTokenFileMessage, principalNotRunningMessage, refusedMessage } from '../cli/principal-messages.js'

export function resolvePrincipalConnectionTarget(opts = {}) {
  const env = opts.env || process.env
  if ((opts.platform || process.platform) === 'win32') return { ok: false, reason: 'WINDOWS_UNSUPPORTED' }
  const flag = opts.tokenFile
  const variable = env.CHROXY_AGENT_TOKEN_FILE || undefined
  if (flag !== undefined && variable !== undefined && resolve(flag) !== resolve(variable)) {
    return { ok: false, reason: 'token_file_conflict' }
  }
  const path = flag ?? variable
  if (typeof path !== 'string' || !path) return { ok: false, reason: 'token_file_unset' }
  // A Watch adapter uses the same loopback address selection as `agent check`.
  // URL overrides are refused, including environment overrides and loopback URLs.
  if (opts.explicitUrl !== undefined || env.CHROXY_AGENT_CONTROL_URL !== undefined) {
    return { ok: false, reason: 'principal_local_only' }
  }
  if (opts.port !== undefined) {
    const portCheck = resolvePrincipalCheckConnection({ port: opts.port })
    if (!portCheck.ok) return portCheck
  }
  const credential = readPrincipalTokenFile(resolve(path))
  if (!credential.ok) return { ok: false, reason: credential.code }
  const target = resolvePrincipalCheckConnection({ port: opts.port }, opts.deps)
  if (!target.ok) return target
  return { ok: true, url: target.url, token: credential.token, source: 'local' }
}

export function principalTargetMessage(target) {
  const reason = target.reason
  if (reason === 'token_file_unset') return 'Name the Watch sign-in file with --token-file <path> or CHROXY_AGENT_TOKEN_FILE.'
  if (reason === 'token_file_conflict') return '--token-file and CHROXY_AGENT_TOKEN_FILE name different files. Use one file.'
  if (reason === 'principal_local_only') return 'Watch sign-ins connect only to this machine. Remove --url and CHROXY_AGENT_CONTROL_URL; use --port if needed.'
  if (reason === 'WINDOWS_UNSUPPORTED') return refusedMessage(reason)
  if (reason === 'not_running') return principalNotRunningMessage
  if (reason?.startsWith('TOKEN_FILE_')) return principalTokenFileMessage(reason)
  return principalConnectionMessage(reason)
}
