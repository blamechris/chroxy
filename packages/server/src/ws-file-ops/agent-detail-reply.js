import { AGENT_DETAIL_LIMITS } from '@chroxy/protocol'

/**
 * The `agent_detail` reply frame (#6777), built in ONE place so that every answer
 * to a request (a definition, a failed read, the plain not-found and the refusal
 * for a connection with no resolvable session) clamps the echoed `name` and
 * normalises `source` the same way and cannot be told apart by shape.
 *
 * @param {{ name?: unknown, source?: unknown, requestId?: unknown }} request
 * @param {string|null|undefined} sessionId
 * @param {object} result the definition fields, or `{ error }`
 */
export function buildAgentDetailReply(request, sessionId, result) {
  const name = typeof request?.name === 'string' ? request.name.slice(0, AGENT_DETAIL_LIMITS.NAME) : ''
  const source = request?.source === 'user' ? 'user' : 'project'
  const response = { ...result, type: 'agent_detail', name, source }
  if (typeof request?.requestId === 'string' && request.requestId) response.requestId = request.requestId
  if (sessionId) response.sessionId = sessionId
  return response
}
