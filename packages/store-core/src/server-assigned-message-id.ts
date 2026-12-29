/** Mirrors packages/server/src/server-assigned-message-id.js; server-assigned ids are daemon wakes. */
export function isServerAssignedMessageId(id: unknown): id is string {
  return typeof id === 'string' && id.startsWith('srv-')
}
