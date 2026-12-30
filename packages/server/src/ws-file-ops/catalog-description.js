/**
 * Turn the head of a catalog Markdown file (an agent or a slash command) into
 * its one-line description.
 *
 * A file with no header uses its first non-blank line that does not start with
 * `#`. A file that opens with a `---` header uses the header's top-level
 * `description:` key when it has a usable one, otherwise the first such line
 * after the header. A header that is not closed within the text yields ''.
 * Pure; one pass over the lines; no YAML library.
 */

export const DESCRIPTION_MAX_CHARS = 120

const BLOCK_INDICATOR = /^[|>][+-]?$/
// A horizontal rule (three or more dashes) is never a description.
const RULE_LINE = /^-{3,}$/
const BYTE_ORDER_MARK = String.fromCharCode(0xFEFF)

function firstBodyLine(lines, from) {
  for (let i = from; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#') || RULE_LINE.test(trimmed)) continue
    return trimmed
  }
  return ''
}

function indentOf(line) {
  return line.length - line.trimStart().length
}

function unquote(value, { flowScalar = false } = {}) {
  const first = value[0]
  if ((first === '"' || first === "'") && value.length >= 2 && value[value.length - 1] === first) {
    const inner = value.slice(1, -1)
    if (first === '"') {
      const escapes = flowScalar ? /\\(["\\nt])/g : /\\(["nt])/g
      return inner.replace(escapes, (_m, c) => (c === 'n' || c === 't' ? ' ' : c))
    }
    return flowScalar ? inner.replace(/''/g, "'") : inner
  }
  return value
}

/** The header's top-level description, or '' when it has none that is usable. */
function headerDescription(header) {
  for (let i = 0; i < header.length; i++) {
    const line = header[i]
    if (!line.startsWith('description:')) continue
    const raw = line.slice('description:'.length).trim()
    if (raw !== '' && !BLOCK_INDICATOR.test(raw)) {
      return unquote(raw).replace(/\s+/g, ' ').trim()
    }
    const parts = []
    for (let j = i + 1; j < header.length; j++) {
      const next = header[j]
      if (next.trim() === '') continue
      if (indentOf(next) === 0) break
      parts.push(next.trim())
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim()
  }
  return ''
}

/**
 * Split a catalog file into its header and the rest. Returns
 * `{ lines, header, bodyStart }`: `header` is the lines between the `---` fences
 * (`null` when the file has no header, or one that is not closed), `bodyStart`
 * the index of the first line after the closing fence (0 with no header).
 * `unclosed` is true for a header that opens and never closes.
 */
function splitHeader(content) {
  let text = String(content)
  if (text.startsWith(BYTE_ORDER_MARK)) text = text.slice(1)
  const lines = text.split(/\r?\n/)
  let start = 0
  while (start < lines.length && lines[start].trim() === '') start++
  if (start >= lines.length || lines[start].trimEnd() !== '---') {
    return { lines, header: null, bodyStart: 0, unclosed: false }
  }
  let end = -1
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trimEnd()
    if (t === '---' || t === '...') { end = i; break }
  }
  if (end === -1) return { lines, header: null, bodyStart: 0, unclosed: true }
  return { lines, header: lines.slice(start + 1, end), bodyStart: end + 1, unclosed: false }
}

/** The description of a split file, uncapped ('' for a header that is not closed). */
function fullDescription({ lines, header, bodyStart, unclosed }) {
  if (unclosed) return ''
  if (header === null) return firstBodyLine(lines, 0)
  // A header value that is only a rule line is as unusable as an empty one.
  const rawHeader = headerDescription(header)
  const fromHeader = RULE_LINE.test(rawHeader) ? '' : rawHeader
  return fromHeader || firstBodyLine(lines, bodyStart)
}

export function descriptionFromHead(content) {
  return fullDescription(splitHeader(content)).slice(0, DESCRIPTION_MAX_CHARS)
}

/** The value of a top-level `key:` line, or null when the header has no such key. */
function headerEntry(header, key) {
  const prefix = key + ':'
  for (let i = 0; i < header.length; i++) {
    if (!header[i].startsWith(prefix)) continue
    return { raw: header[i].slice(prefix.length).trim(), index: i }
  }
  return null
}

/**
 * Commas outside balanced parentheses and outside a quoted item (a quote opens only at
 * the start of an item). One linear pass. Returns null when the text is not well
 * formed (an open parenthesis or quote at the end).
 */
function scanSplit(text) {
  const parts = []
  let quote = null
  let depth = 0
  let start = 0
  let blank = true // only whitespace so far in the current item
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      // YAML double quotes escape the next character; single quotes double themselves.
      // Consume pairs so an even run of backslashes still permits a closing quote.
      if (quote === '"' && c === '\\') { i++; continue }
      if (quote === "'" && c === "'" && text[i + 1] === "'") { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (blank && (c === '"' || c === "'")) { quote = c; blank = false; continue }
    if (c === ',' && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; blank = true; continue }
    if (c === '(') depth++
    else if (c === ')' && depth > 0) depth--
    if (blank && c.trim() !== '') blank = false
  }
  if (depth > 0 || quote) return null
  parts.push(text.slice(start))
  return parts
}

/** Split text into list items: scanSplit, or a plain comma split when it is not well formed. */
function splitParts(text) {
  return scanSplit(text) || text.split(',')
}

/**
 * Decode one tool scalar, discarding blanks and lone quotes from malformed-input
 * recovery. Quotes inside a properly quoted scalar are content, not more syntax.
 */
function toolItem(value) {
  const trimmed = value.trim()
  if (trimmed === '"' || trimmed === "'") return ''
  return unquote(trimmed, { flowScalar: true }).trim()
}

/**
 * Split a tools list on commas that are not inside balanced parentheses (so
 * `Bash(a, b)` stays one entry) or inside a quoted item. Flow-list items follow
 * YAML's flow-scalar quote rules: unquote once, keeping inner quotes and commas.
 * Only a wholly quoted tools scalar is split one more level (`"Read, Write"`
 * is two tools). Malformed text falls back to a plain comma split, omitting lone
 * quote fragments. No recursion: linear in the text length however quotes nest.
 */
function splitList(text, { scalar = false } = {}) {
  const items = []
  const parts = splitParts(text)
  for (const part of parts) {
    const trimmed = part.trim()
    const inner = toolItem(trimmed)
    if (scalar && parts.length === 1 && inner.length < trimmed.length && inner !== trimmed) {
      // A quoted tools scalar holds a comma list; list items never take this path.
      for (const piece of splitParts(inner)) {
        const item = toolItem(piece)
        if (item !== '') items.push(item)
      }
    } else if (inner !== '') {
      items.push(inner)
    }
  }
  return items
}

/**
 * The header's `tools` allowlist as written: a comma-separated scalar
 * (`tools: Read, Grep`), a flow list (`tools: [Read, Grep]`) or a block list of
 * `- item` lines. Returns undefined when the key is absent or has no entries (the
 * agent inherits every tool), never an empty array.
 */
function headerTools(header) {
  const entry = headerEntry(header, 'tools')
  if (!entry) return undefined
  let items
  const raw = entry.raw
  if (raw === '' || BLOCK_INDICATOR.test(raw)) {
    items = []
    for (let j = entry.index + 1; j < header.length; j++) {
      const next = header[j]
      if (next.trim() === '') continue
      if (indentOf(next) === 0) break
      const trimmed = next.trim()
      if (!trimmed.startsWith('-')) continue
      const item = toolItem(trimmed.slice(1))
      if (item !== '') items.push(item)
    }
  } else {
    if (raw.startsWith('[') && raw.endsWith(']')) {
      // A flow list: each item is unquoted on its own.
      items = splitList(raw.slice(1, -1))
    } else {
      items = splitList(raw, { scalar: true })
    }
  }
  return items.length > 0 ? items : undefined
}

/** The header's `model` scalar as written, or undefined when absent or empty. */
function headerModel(header) {
  const entry = headerEntry(header, 'model')
  if (!entry || entry.raw === '' || BLOCK_INDICATOR.test(entry.raw)) return undefined
  const model = unquote(entry.raw).trim()
  return model === '' ? undefined : model
}

/**
 * The parts of a custom agent's Markdown file the detail view shows:
 * `{ description, tools?, model?, body }`.
 *
 * `description` is the full header description (collapsed to one line, not cut at
 * the list's {@link DESCRIPTION_MAX_CHARS}), found by the same rule as
 * {@link descriptionFromHead}. `tools` and `model` come from the header as
 * written; an absent key is an ABSENT field (the agent inherits), not an empty
 * one, and keys other than these are ignored. `body` is everything after the
 * closing fence, with line endings normalised to `\n` and leading blank lines
 * dropped. A file with no header, or one that is not closed, is all body with no
 * tools and no model. Pure; never throws on text input.
 */
export function parseAgentFile(content) {
  const split = splitHeader(content)
  const description = fullDescription(split)
  const body = split.lines.slice(split.bodyStart).join('\n').replace(/^\n+/, '')
  if (split.header === null) return { description, body }
  const tools = headerTools(split.header)
  const model = headerModel(split.header)
  return {
    description,
    ...(tools ? { tools } : {}),
    ...(model ? { model } : {}),
    body,
  }
}
