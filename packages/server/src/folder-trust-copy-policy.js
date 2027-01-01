/** Copy eligibility is deliberately narrower than direct trust. Bump on ANY policy change. */
import { load, JSON_SCHEMA } from 'js-yaml'

export const copyPolicy = 3
export const COPY_LOAD_SURFACES = Object.freeze([
  '.claude/**', 'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.mcp.json',
  'instruction-and-rule-imports', 'ancestor-files', 'main-read-through',
])

const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const strings = (x) => Array.isArray(x) && x.every((v) => typeof v === 'string')
const empty = (x) => plain(x) && Object.keys(x).length === 0
const commands = new Set(['hooks', 'statusline', 'apikeyhelper', 'awsauthrefresh', 'awscredentialexport', 'otelheadershelper', 'filesuggestion', 'extraknownmarketplaces', 'headershelper'])
const scalar = (x) => typeof x === 'string' || typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x))

// Reject duplicates before JSON.parse can erase them. JSON_SCHEMA has no executable tags.
// The independent JSON parse ensures YAML-only syntax is not admitted for settings.
export function parseCopyDocument(text, json = true) {
  if (Buffer.byteLength(text) > 256 * 1024) throw new Error('document too large')
  if (json) JSON.parse(text)
  const value = load(text, { schema: JSON_SCHEMA, json: false })
  const seen = new Set()
  let count = 0
  function visit(x, depth) {
    if (++count > 20000 || depth > 32) throw new Error('document budget')
    if (x === null || typeof x !== 'object') return
    if (seen.has(x)) throw new Error('aliases are not copy eligible')
    seen.add(x)
    const keys = new Set()
    for (const key of Object.keys(x)) {
      const folded = key.normalize('NFC').toLowerCase()
      if (keys.has(folded) || ['__proto__', 'constructor', 'prototype'].includes(folded)) throw new Error('ambiguous key')
      keys.add(folded)
      visit(x[key], depth + 1)
    }
  }
  visit(value, 0)
  if (!plain(value)) throw new Error('object required')
  return value
}

function mcp(value) {
  if (!plain(value)) return 'unverifiable'
  for (const server of Object.values(value)) {
    if (!plain(server)) return 'unverifiable'
    if ('command' in server || 'args' in server || 'env' in server || server.type === 'stdio') return 'runs_commands'
    for (const key of Object.keys(server)) {
      if (commands.has(key.toLowerCase())) return 'runs_commands'
      if (!['type', 'url', 'headers'].includes(key)) return 'unverifiable'
    }
    if (typeof server.url !== 'string' || !/^https?:\/\//.test(server.url)) return 'unverifiable'
    if (server.type !== undefined && !['http', 'sse'].includes(server.type)) return 'unverifiable'
    if (server.headers !== undefined && (!plain(server.headers) || !Object.values(server.headers).every((v) => typeof v === 'string'))) return 'unverifiable'
  }
  return null
}

function permissions(value) {
  if (!plain(value)) return false
  return Object.entries(value).every(([k, v]) => (
    ['allow', 'deny', 'ask'].includes(k) ? strings(v)
      : k === 'defaultMode' ? typeof v === 'string'
        : k === 'disableBypassPermissionsMode' && typeof v === 'string'
  ))
}

/** null is eligible. Unknown spelling, shape or key always refuses. */
export function classifyCopyDocument(text, kind) {
  try {
    let source = text
    if (kind === 'frontmatter') {
      // Accept common text-loader normalization; ambiguous opening delimiters
      // refuse rather than silently treating metadata as an inert body.
      source = source.replace(/\r\n?/g, '\n').replace(/^[\s\uFEFF]*/, '')
      if (!source.startsWith('---')) return null
      const match = /^---[^\S\n]*\n([\s\S]*?)\n---[^\S\n]*(?:\n|$)/.exec(source)
      if (!match) return 'unverifiable'
      source = match[1]
    }
    const doc = parseCopyDocument(source, kind !== 'frontmatter')
    for (const [key, value] of Object.entries(doc)) {
      const folded = key.toLowerCase()
      if (commands.has(folded)) return 'runs_commands'
      if (folded === 'enabledplugins') {
        if (key !== 'enabledPlugins' || !empty(value)) return 'runs_commands'
        continue
      }
      if (key === 'env') {
        if (!empty(value)) return 'runs_commands'
        continue
      }
      if (key === 'mcpServers') {
        const refusal = mcp(value)
        if (refusal) return refusal
        continue
      }
      if (kind === 'mcp') return 'unverifiable'
      if (kind === 'frontmatter') {
        if (['name', 'description', 'model', 'permissionMode', 'memory', 'color', 'argument-hint', 'context', 'agent'].includes(key) && typeof value === 'string') continue
        if (['tools', 'disallowedTools', 'allowed-tools', 'paths'].includes(key) && (typeof value === 'string' || strings(value))) continue
        if (['disable-model-invocation', 'user-invocable', 'background', 'isolation'].includes(key) && typeof value === 'boolean') continue
        if (key === 'maxTurns' && Number.isSafeInteger(value) && value > 0) continue
        return 'unverifiable'
      }
      if (['model', 'outputStyle', 'language'].includes(key) && typeof value === 'string') continue
      if (['includeCoAuthoredBy', 'alwaysThinkingEnabled'].includes(key) && typeof value === 'boolean') continue
      if (key === 'permissions' && permissions(value)) continue
      if (key === 'attribution' && plain(value) && Object.entries(value).every(([k, v]) => ['commit', 'pr'].includes(k) && typeof v === 'string')) continue
      if (key === '$schema' && typeof value === 'string') continue
      // No implicit allowance of nested objects or future features.
      if (!scalar(value)) return 'unverifiable'
      return 'unverifiable'
    }
    return null
  } catch { return 'unverifiable' }
}
