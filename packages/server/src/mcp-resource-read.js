/**
 * Read one MCP resource for a client (#6975).
 *
 * The dashboard's `@`-picker lists the resources a BYOK session's MCP servers
 * offer (`file_list.resources`, from `getMcpResources()`). Choosing one asks the
 * daemon for its text through `mcp_resource_read`; this module is the part that
 * decides whether the read may happen and shapes the answer. It speaks to MCP
 * only through the session's existing `readMcpResource`.
 *
 * What it guarantees:
 *   - the (server, uri) pair is one the session's own listing offers right now.
 *     Anything else is refused before any MCP call, so a client cannot make the
 *     daemon read an arbitrary URI through a server. A resource TEMPLATE
 *     (`resources/templates/list`) is never in that listing, so a URI built from a
 *     template is refused too: templates are out of scope.
 *   - the returned text is bounded by MCP_RESOURCE_TEXT_MAX_CHARS and is refused,
 *     never cut, when it is longer.
 *   - the call is bounded in time and every failure becomes a refusal with a
 *     reason; nothing here throws to the caller.
 *   - only text is returned. `blob` parts are counted and left out; a resource
 *     with no text part at all is refused as binary.
 *
 * The text and every message that quotes a server are third-party content: control
 * characters are removed from anything this module composes into a reason.
 */
import { MCP_RESOURCE_TEXT_MAX_CHARS } from '@chroxy/protocol'

/** Outer bound on one read; the fleet's own per-call timeout is the same 30 s. */
export const MCP_RESOURCE_READ_TIMEOUT_MS = 30_000

const REASON_MAX = 300
const MIME_MAX = 128
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g

/** Plain, one-line, bounded text for a reason or a MIME type quoted from a server. */
export function cleanServerText(value, max = REASON_MAX) {
  if (typeof value !== 'string') return ''
  const flat = value.replace(CONTROL_CHARS, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function refuse(code, error) {
  return { ok: false, code, error }
}

function formatCount(n) {
  return n.toLocaleString('en-US')
}

/**
 * @param {object} session  the resolved session object (BYOK exposes the accessors)
 * @param {{ server: string, uri: string }} target
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<
 *   { ok: true, text: string, mimeType?: string, omittedBinaryParts: number } |
 *   { ok: false, code: string, error: string }
 * >}
 */
export async function readListedMcpResource(session, { server, uri }, { timeoutMs = MCP_RESOURCE_READ_TIMEOUT_MS } = {}) {
  if (!session || typeof session.getMcpResources !== 'function' || typeof session.readMcpResource !== 'function') {
    return refuse('not_supported', 'This session has no MCP resources.')
  }

  let listed
  try {
    listed = session.getMcpResources()
  } catch {
    return refuse('read_failed', 'The session\'s MCP resources could not be listed.')
  }
  const offered = Array.isArray(listed) && listed.some((r) => r && r.server === server && r.uri === uri)
  if (!offered) {
    return refuse('not_listed', 'This session\'s MCP servers do not offer that resource.')
  }

  let result
  let timer = null
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { chroxyTimeout: true })), timeoutMs)
    })
    result = await Promise.race([session.readMcpResource(server, uri, timeoutMs), timeout])
  } catch (err) {
    if (err && err.chroxyTimeout) {
      return refuse('timeout', `The MCP server did not answer within ${Math.round(timeoutMs / 1000)} seconds.`)
    }
    const reason = cleanServerText(err?.message)
    return refuse('read_failed', reason ? `The MCP server could not read the resource: ${reason}` : 'The MCP server could not read the resource.')
  } finally {
    if (timer) clearTimeout(timer)
  }

  const contents = Array.isArray(result?.contents) ? result.contents : null
  if (!contents) return refuse('read_failed', 'The MCP server returned no contents for the resource.')

  const textParts = []
  let omittedBinaryParts = 0
  const mimeTypes = new Set()
  for (const part of contents) {
    if (!part || typeof part !== 'object') continue
    if (typeof part.text === 'string') {
      textParts.push(part.text)
      mimeTypes.add(cleanServerText(part.mimeType, MIME_MAX))
    } else if (typeof part.blob === 'string') {
      omittedBinaryParts += 1
    }
  }

  if (textParts.length === 0) {
    return omittedBinaryParts > 0
      ? refuse('binary', 'This is a binary resource and cannot be attached.')
      : refuse('empty', 'The resource has no text to attach.')
  }

  const text = textParts.join('\n\n')
  if (text.trim().length === 0) return refuse('empty', 'The resource has no text to attach.')
  if (text.length > MCP_RESOURCE_TEXT_MAX_CHARS) {
    return refuse(
      'too_large',
      `The resource is too large to attach (${formatCount(text.length)} characters; the limit is ${formatCount(MCP_RESOURCE_TEXT_MAX_CHARS)}).`,
    )
  }
  // One type for the joined text only when every text part names the same one.
  const [onlyType] = mimeTypes
  const mimeType = mimeTypes.size === 1 && onlyType ? onlyType : undefined
  return { ok: true, text, ...(mimeType ? { mimeType } : {}), omittedBinaryParts }
}
