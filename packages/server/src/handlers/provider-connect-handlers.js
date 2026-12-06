/**
 * Handlers: provider_connect, provider_disconnect, provider_connection_status
 * (#9579) — connect OpenRouter from the dashboard instead of the CLI + shell.
 *
 * ── Authority ─────────────────────────────────────────────────────────────────
 * These write (and read the state of) a host credential, so they are STRICTER than
 * the `set_credential` family, which only refuses a session-bound client. Here the
 * caller must hold the PRIMARY token: not a pairing-issued token (a paired phone
 * holds an unbound session token and must not be able to plant or remove the
 * owner's billing key), not a session-bound client, not an agent principal.
 * The gate is the first statement; a refusal reads nothing, writes nothing, makes
 * no network request, and never echoes the key.
 *
 * ── Secrecy ───────────────────────────────────────────────────────────────────
 * The key arrives in `provider_connect` and goes only to OpenRouter's key check and
 * the credential store. It is never logged, never placed in a reply, and the reply
 * is sent to the requester only — nothing about provider state is broadcast; the
 * requesting dashboard re-requests `list_providers` itself.
 *
 * Only `openrouter` is supported. Every URL used is a constant in
 * openrouter-connect.js; nothing from the message can steer a request.
 */
import { sendError } from '../handler-utils.js'
import { isBoundClient } from '../environments/authority.js'
import { authorizedFor } from '../connection-authority.js'
import { sessionLogger, createLogger } from '../logger.js'
import {
  OPENROUTER_PROVIDER_ID,
  connectOpenRouter,
  disconnectOpenRouter,
  getOpenRouterStatus,
} from '../openrouter-connect.js'

const log = createLogger('provider-connect')

/** @returns {boolean} true when the caller was refused (the handler must return). */
export function rejectProviderConnectUnlessPrimary(ws, client, msg, ctx, op) {
  if (client?.isPrimaryToken === true && !isBoundClient(client) && client?.pairingCredential == null) return false
  sessionLogger(client?.boundSessionId).warn(
    `Client ${client?.id} attempted ${op} — rejected (provider connection needs the primary token on an unbound, unpaired connection)`,
  )
  sendError(
    ws,
    msg?.requestId,
    'PROVIDER_CONNECT_FORBIDDEN',
    'Connecting or removing a provider needs the primary API token. Use it from a device with access to this machine.',
    undefined,
    ctx,
  )
  return true
}

const requestIdOf = (msg) => (typeof msg?.requestId === 'string' ? msg.requestId : null)

function unsupported(ws, msg, ctx) {
  sendError(ws, msg?.requestId, 'INVALID_REQUEST', `Unsupported provider: only "${OPENROUTER_PROVIDER_ID}" can be connected from the UI`, undefined, ctx)
}

function sendConnection(ws, msg, ctx, connection) {
  ctx.transport.send(ws, { type: 'provider_connection', requestId: requestIdOf(msg), ...connection })
}

function hasLiveOpenRouterSession(ctx) {
  try {
    const list = ctx.sessions?.sessionManager?.listSessions?.()
    return Array.isArray(list) && list.some((s) => s?.provider === OPENROUTER_PROVIDER_ID)
  } catch {
    return false
  }
}

async function handleProviderConnect(ws, client, msg, ctx) {
  if (rejectProviderConnectUnlessPrimary(ws, client, msg, ctx, 'provider_connect')) return
  if (msg?.provider !== OPENROUTER_PROVIDER_ID) { unsupported(ws, msg, ctx); return }
  let result
  try {
    result = await connectOpenRouter(msg.apiKey, ctx.openRouterConnectDeps, { isAuthorized: authorizedFor(ctx, client) })
  } catch (err) {
    // Logged by message only: never the message body, which holds the key.
    log.warn(`provider_connect failed unexpectedly: ${err?.message}`)
    sendError(ws, msg?.requestId, 'PROVIDER_CONNECT_FAILED', 'Connecting OpenRouter failed unexpectedly.', undefined, ctx)
    return
  }
  if (!result.ok) {
    sendError(ws, msg?.requestId, result.code, result.message, undefined, ctx)
    return
  }
  sendConnection(ws, msg, ctx, result.connection)
}

async function handleProviderDisconnect(ws, client, msg, ctx) {
  if (rejectProviderConnectUnlessPrimary(ws, client, msg, ctx, 'provider_disconnect')) return
  if (msg?.provider !== OPENROUTER_PROVIDER_ID) { unsupported(ws, msg, ctx); return }
  let result
  try {
    result = await disconnectOpenRouter(ctx.openRouterConnectDeps, { isAuthorized: authorizedFor(ctx, client), hasLiveSessions: () => hasLiveOpenRouterSession(ctx) })
  } catch (err) {
    log.warn(`provider_disconnect failed unexpectedly: ${err?.message}`)
    sendError(ws, msg?.requestId, 'PROVIDER_DISCONNECT_FAILED', 'Removing OpenRouter failed unexpectedly.', undefined, ctx)
    return
  }
  if (!result.ok) {
    sendError(ws, msg?.requestId, result.code, result.message, undefined, ctx)
    return
  }
  sendConnection(ws, msg, ctx, result.connection)
}

function handleProviderConnectionStatus(ws, client, msg, ctx) {
  if (rejectProviderConnectUnlessPrimary(ws, client, msg, ctx, 'provider_connection_status')) return
  if (msg?.provider !== OPENROUTER_PROVIDER_ID) { unsupported(ws, msg, ctx); return }
  sendConnection(ws, msg, ctx, getOpenRouterStatus())
}

export const providerConnectHandlers = {
  provider_connect: handleProviderConnect,
  provider_disconnect: handleProviderDisconnect,
  provider_connection_status: handleProviderConnectionStatus,
}
