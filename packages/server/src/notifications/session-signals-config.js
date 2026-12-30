import { isAbsolute } from 'node:path'

export const SIGNAL_LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,79}$/u
export const MAILBOX_NOTE_ID = /^[a-z0-9][a-z0-9-]{0,63}-\d{13}$/i
export const MAILBOX_NOTE_FILE = new RegExp(MAILBOX_NOTE_ID.source.slice(0, -1) + '\\.json$', 'i')
const LOCAL_MAILBOX = /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*$/i
const MAIL_DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

export function gmailAccount(value) {
  if (typeof value !== 'string' || /[^\x21-\x7e]/.test(value) || !/^[a-z0-9][a-z0-9.]{0,62}@gmail\.com$/i.test(value)) return null
  return value.toLowerCase()
}

export function resolveGmailSignalRoute(value) {
  const sender = gmailAccount(value?.gmailSender)
  const recipient = value?.gmailRecipient
  if (!sender || typeof recipient !== 'string' || recipient.length > 254 || /[^\x21-\x7e]/.test(recipient)) return null
  const [local, domain, extra] = recipient.split('@')
  if (extra !== undefined || !domain || local.length > 64 || !LOCAL_MAILBOX.test(local) || !MAIL_DOMAIN.test(domain)) return null
  return { sender, recipient: `${local}@${domain.toLowerCase()}` }
}

function isMailboxDirectory(path) {
  return typeof path === 'string' && isAbsolute(path) && !path.includes('\0')
}

export function validateSessionSignalRelayConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'expected an object'
  if (Object.keys(value).some(key => !['enabled', 'indyMailboxDir', 'agentMailboxDirs', 'watchedMailboxDirs', 'shareSessionNames',
    'shareProjectNames', 'claudeDelivery', 'claudeOnly', 'gmailSender', 'gmailRecipient'].includes(key))) {
    return 'unsupported session signal setting'
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') return 'enabled must be a boolean'
  if (value.indyMailboxDir !== undefined && !isMailboxDirectory(value.indyMailboxDir)) {
    return 'indyMailboxDir must be an absolute local directory'
  }
  if (value.agentMailboxDirs !== undefined && (!Array.isArray(value.agentMailboxDirs) ||
      value.agentMailboxDirs.length > 32 || !value.agentMailboxDirs.every(isMailboxDirectory))) {
    return 'agentMailboxDirs must contain up to 32 absolute local directories'
  }
  if (value.watchedMailboxDirs !== undefined && (!Array.isArray(value.watchedMailboxDirs) ||
      value.watchedMailboxDirs.length > 8 || !value.watchedMailboxDirs.every(isMailboxDirectory))) {
    return 'watchedMailboxDirs must contain up to 8 absolute local directories'
  }
  // Accept existing config files, but delivery is now selected per recipient.
  if (value.claudeOnly !== undefined && typeof value.claudeOnly !== 'boolean') return 'claudeOnly must be a boolean'
  if (value.claudeDelivery !== undefined && !['stub', 'gmail'].includes(value.claudeDelivery)) {
    return 'claudeDelivery must be stub or gmail'
  }
  for (const key of ['shareSessionNames', 'shareProjectNames']) {
    const names = value[key]
    if (names !== undefined && (!Array.isArray(names) || names.length > 100 ||
        names.some(name => typeof name !== 'string' || !SIGNAL_LABEL.test(name)))) {
      return `${key} must contain up to 100 short labels`
    }
  }
  return null
}

export function validateSessionSignalsConfig(value) {
  const invalid = validateSessionSignalRelayConfig(value)
  if (invalid) return invalid
  if ((value.claudeDelivery === 'gmail' || value.gmailSender !== undefined || value.gmailRecipient !== undefined) &&
      !resolveGmailSignalRoute(value)) return 'Gmail requires an explicit gmailSender account and one valid gmailRecipient address'
  return null
}
