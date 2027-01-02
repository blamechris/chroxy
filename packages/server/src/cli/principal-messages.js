import { LIVENESS_UNVERIFIED_MESSAGE } from './connection-state.js'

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

export function refusedMessage(code) {
  return refusalMessages[code] || (/^E[A-Z0-9]+$/.test(code)
    ? `The sign-in request could not access its files. Check folder permissions and available disk space. (${code})`
    : 'Agent sign-in request refused.')
}


export const noSignedInServer = 'No Chroxy server with sign-in was found. If one runs without sign-in, agent limits do not apply there.'
export const principalNotRunningMessage = 'Chroxy is not running. Start the local Chroxy server and try again.'

export function principalTokenFileMessage(code) {
  return code === 'TOKEN_FILE_MISSING' ? 'Agent token file is missing. It may have been revoked.'
    : code === 'TOKEN_FILE_PERMISSIONS' ? 'Agent token file is too open. Set its permissions to 0600.'
      : 'This is not a trusted Chroxy agent token file. Use its original owner-only regular file; links are refused.'
}

export function principalConnectionMessage(reason) {
  return reason === 'liveness_unverified' ? LIVENESS_UNVERIFIED_MESSAGE
    : reason === 'bad_port' ? 'Port must be an integer from 1 to 65535.'
      : reason === 'missing_port' ? 'No local port was recorded. Supply --port <port>.' : noSignedInServer
}

export function principalFailureMessage(error) {
  if (error?.code === 'ECONNREFUSED') return { reason: 'not_running', message: principalNotRunningMessage }
  if (['AUTH_DISABLED', 'auth_disabled', 'agents_off', 'AGENTS_OFF', 'expired', 'EXPIRED', 'connection_limit', 'audit_unavailable'].includes(error?.code)) {
    return { reason: error.code, message: refusedMessage(error.code) }
  }
  if (error?.code === 'INVALID_PRINCIPAL_REPLY') return { reason: error.code, message: 'The server did not confirm a Watch sign-in. Agent limits could not be verified.' }
  if (error?.code === 'AUTH_FAILED') {
    for (const reason of ['connection_limit', 'audit_unavailable', 'rate_limited', 'agents_off', 'expired', 'auth_disabled']) {
      if (error.message === `daemon rejected authentication: ${reason}`) return { reason, message: refusedMessage(reason) }
    }
    return { reason: 'refused', message: 'Agent sign-in refused. It may be expired, revoked or turned off.' }
  }
  if (error?.code === 'NOT_CONNECTED') return { reason: 'unavailable', message: 'Agent sign-in ended. It may be expired, revoked or turned off. Check the local Chroxy server.' }
  return { reason: 'unavailable', message: 'Could not reach the local Chroxy server or complete the check.' }
}
