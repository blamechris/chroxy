export const SERVER_ASSIGNED_ID_PREFIX = 'srv-'

export function isServerAssignedMessageId(id) {
  return typeof id === 'string' && id.startsWith(SERVER_ASSIGNED_ID_PREFIX)
}
