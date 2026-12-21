import { isAbsolute } from 'node:path'

export const SIGNAL_LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,79}$/u

export function validateSessionSignalsConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'expected an object'
  if (Object.keys(value).some(key => !['enabled', 'indyMailboxDir', 'shareSessionNames'].includes(key))) {
    return 'supported keys are enabled, indyMailboxDir and shareSessionNames'
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') return 'enabled must be a boolean'
  if (value.indyMailboxDir !== undefined &&
      (typeof value.indyMailboxDir !== 'string' || !isAbsolute(value.indyMailboxDir) || value.indyMailboxDir.includes('\0'))) {
    return 'indyMailboxDir must be an absolute local directory'
  }
  if (value.shareSessionNames !== undefined &&
      (!Array.isArray(value.shareSessionNames) || value.shareSessionNames.length > 100 ||
        value.shareSessionNames.some(name => typeof name !== 'string' || !SIGNAL_LABEL.test(name)))) {
    return 'shareSessionNames must contain up to 100 short session labels'
  }
  return null
}
