import { createHash } from 'node:crypto'

/**
 * #9530: who owns a push registration, and whether it outlives the connection.
 *
 * Audit blocker 6 (2026-04-11) pruned every push token when the connection that
 * registered it closed, so that a client could not register a token, leave, and
 * keep receiving prompts. That also silenced a paired phone as soon as iOS
 * suspended the app and its socket dropped. A registration is now owned by the
 * CREDENTIAL that made it when that credential is durable and revocable:
 *
 * - a paired device's session token -> `pair:<credential id>`; it ends when the
 *   token is revoked, expires or is evicted (`session_token_removed`);
 * - the current primary token -> `primary:<digest>`; it ends when the primary
 *   token rotates or is revoked.
 *
 * Everything else (an agent principal, --no-auth, a token that is not the
 * current one) stays owned by the connection and is pruned on disconnect, as
 * before. Owner keys are one-way digests: no credential is written to disk.
 *
 * @param {object} client - the authenticated connection
 * @param {{ pairingManager?: object|null, tokenManager?: object|null }} services
 * @returns {{ ownerId: string, durable: boolean }}
 */
export function pushTokenOwner(client, { pairingManager = null, tokenManager = null } = {}) {
  const connection = { ownerId: client.id, durable: false }
  if (client.principal != null) return connection
  const cred = client.pairingCredential
  if (typeof cred === 'string' && cred.length > 0) {
    if (pairingManager?.isSessionTokenLive?.(cred) !== true) return connection
    return { ownerId: `pair:${pairingManager.credentialId(cred)}`, durable: true }
  }
  if (client.isPrimaryToken === true && client.boundSessionId == null &&
      typeof client.authToken === 'string' && tokenManager?.isCurrentToken?.(client.authToken) === true) {
    return { ownerId: primaryOwnerId(client.authToken), durable: true }
  }
  return connection
}

/**
 * The durable owner key for a primary token.
 * @param {string} token
 * @returns {string}
 */
export function primaryOwnerId(token) {
  return `primary:${createHash('sha256').update(token).digest('hex').slice(0, 16)}`
}
