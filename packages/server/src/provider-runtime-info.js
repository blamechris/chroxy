import { getProviderRuntimeInfo } from './providers.js'

/** Refresh the session-scoped runtime snapshot after a capability changes. */
export function broadcastProviderRuntimeInfo(broadcastToSession, sessionId, entry) {
  if (!entry?.session) return
  broadcastToSession(sessionId, {
    type: 'provider_runtime_info',
    sessionId,
    ...getProviderRuntimeInfo(entry.provider, entry.session),
  })
}
