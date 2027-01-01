/**
 * Attaching an MCP resource to the composer (#6975).
 *
 * Choosing a resource in the `@`-picker fetches its text and stashes it as a
 * composer block, exactly like a terminal excerpt (#8312): the textarea carries a
 * `[Pasted text #N …]` marker, the content travels in the operator's own message
 * when the marker is expanded at send, and the chip can be inspected or removed
 * first. This module is the pure part: the labelled content, the label, the size
 * refusal and the wording of a refusal. It reads no DOM and sends nothing.
 *
 * The text and the names come from a third-party MCP server. They are carried as
 * plain data: the label is shown as text, never markup, and control characters in
 * the name, server or URI are flattened before they reach the header line or the
 * chip, so a hostile name cannot add a line to the header or hide in the label.
 */
import { MCP_RESOURCE_TEXT_MAX_CHARS } from '@chroxy/protocol'
import { utf16Prefix } from '@chroxy/store-core'
import { SERVER_INPUT_MAX_CHARS } from './terminal-excerpt'

export { MCP_RESOURCE_TEXT_MAX_CHARS }

const NAME_MAX = 120
const URI_MAX = 300
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069"]+/g

/** One line of plain text, no control, bidi or quote characters, bounded; never empty. */
export function sanitizeResourcePart(value: string | null | undefined, max: number, fallback: string): string {
  const flat = (typeof value === 'string' ? value : '').replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim()
  const bounded = flat.length > max ? `${utf16Prefix(flat, max - 1)}…` : flat
  return bounded || fallback
}

/** The chip label: `server · name`, plain text. */
export function mcpResourceLabel(server: string, name: string | null | undefined, uri: string): string {
  return `${sanitizeResourcePart(server, NAME_MAX, 'MCP server')} · ${sanitizeResourcePart(name, NAME_MAX, sanitizeResourcePart(uri, URI_MAX, 'resource'))}`
}

export type McpResourceBlockBuilt = {
  ok: true
  /** What the message carries once the chip is expanded: a source line, a newline, the text. */
  content: string
  label: string
}
export type McpResourceBlockRefused = { ok: false; reason: string }

/**
 * Build the block for a fetched resource, or refuse it. `usedChars` is what the
 * composer's draft already expands to, so the whole message stays inside the
 * server's per-message cap.
 */
export function buildMcpResourceBlock(args: {
  server: string
  name?: string | null
  uri: string
  text: string
  mimeType?: string
  omittedBinaryParts?: number
  usedChars?: number
}): McpResourceBlockBuilt | McpResourceBlockRefused {
  const { server, name, uri, text, mimeType, omittedBinaryParts = 0, usedChars = 0 } = args
  if (text.length > MCP_RESOURCE_TEXT_MAX_CHARS) {
    return {
      ok: false,
      reason: `This resource is too large to attach (${text.length.toLocaleString('en-US')} characters; the limit is ${MCP_RESOURCE_TEXT_MAX_CHARS.toLocaleString('en-US')}).`,
    }
  }
  const label = mcpResourceLabel(server, name, uri)
  const cleanServer = sanitizeResourcePart(server, NAME_MAX, 'MCP server')
  const cleanName = sanitizeResourcePart(name, NAME_MAX, sanitizeResourcePart(uri, URI_MAX, 'resource'))
  const cleanUri = sanitizeResourcePart(uri, URI_MAX, 'resource')
  const type = mimeType ? sanitizeResourcePart(mimeType, 100, '') : ''
  const details = [cleanUri, type, omittedBinaryParts > 0 ? `${omittedBinaryParts} binary part${omittedBinaryParts === 1 ? '' : 's'} not included` : '']
    .filter(Boolean)
    .join(', ')
  const header = `[MCP resource "${cleanName}" from server "${cleanServer}" (${details})]`
  const content = `${header}\n${text}`
  if (usedChars + content.length > SERVER_INPUT_MAX_CHARS) {
    return {
      ok: false,
      reason: 'This would make the message too large to send. Send the current message first, or attach less.',
    }
  }
  return { ok: true, content, label }
}

/** The sentence a failed attach shows, naming the resource it was for. */
export function describeMcpResourceFailure(label: string, error: string): string {
  const reason = sanitizeResourcePart(error, 300, 'it could not be read')
  return `Could not attach MCP resource ${label}: ${reason}`
}
