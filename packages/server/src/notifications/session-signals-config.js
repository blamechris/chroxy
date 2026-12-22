import { isAbsolute } from 'node:path'

export const SIGNAL_LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,79}$/u

export function validateSessionSignalsConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'expected an object'
  if (Object.keys(value).some(key => !['enabled', 'indyMailboxDir', 'shareSessionNames', 'shareProjectNames', 'claudeDelivery', 'claudeOnly'].includes(key))) {
    return 'supported keys are enabled, indyMailboxDir, shareSessionNames, shareProjectNames, claudeDelivery and claudeOnly'
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') return 'enabled must be a boolean'
  if (value.indyMailboxDir !== undefined &&
      (typeof value.indyMailboxDir !== 'string' || !isAbsolute(value.indyMailboxDir) || value.indyMailboxDir.includes('\0'))) {
    return 'indyMailboxDir must be an absolute local directory'
  }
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
