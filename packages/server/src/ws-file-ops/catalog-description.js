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

function unquote(value) {
  const first = value[0]
  if ((first === '"' || first === "'") && value.length >= 2 && value[value.length - 1] === first) {
    const inner = value.slice(1, -1)
    if (first === '"') return inner.replace(/\\(["nt])/g, (_m, c) => (c === '"' ? '"' : ' '))
    return inner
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

/** Plain split on every comma, each part trimmed and unquoted on its own. */
function plainSplit(text) {
  return text.split(',').map(item => unquote(item.trim()).trim()).filter(item => item !== '')
}

/**
 * Split a tools list on commas that are not inside balanced parentheses (so
 * `Bash(a, b)` stays one entry) and not inside a quoted item (a quote opens only at
 * the start of an item). Each item is unquoted on its own; an item that was wholly
 * quoted and still holds commas outside parentheses once unquoted is split again
 * (`["Read, Write"]` is two tools). When the scan ends inside an open parenthesis or
 * quote the text is not well formed, so it falls back to a plain comma split and
 * no tool name is lost.
 */
function splitList(text) {
  const parts = []
  let depth = 0
  let quote = null
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === quote) quote = null
    } else if ((c === '"' || c === "'") && text.slice(start, i).trim() === '') {
      quote = c
    } else if (c === '(') {
      depth++
    } else if (c === ')') {
      if (depth > 0) depth--
    } else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  if (depth > 0 || quote) return plainSplit(text)
  parts.push(text.slice(start))
  const items = []
  for (const part of parts) {
    const trimmed = part.trim()
    const inner = unquote(trimmed).trim()
    if (inner !== trimmed && inner.length < trimmed.length) {
      // Wholly quoted: split it again when it holds commas outside parentheses.
      const again = splitList(inner)
      items.push(...again)
    } else if (inner !== '') {
      items.push(inner)
    }
  }
  return items.filter(item => item !== '')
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
      const item = unquote(trimmed.slice(1).trim()).trim()
      if (item !== '') items.push(item)
    }
  } else {
    if (raw.startsWith('[') && raw.endsWith(']')) {
      // A flow list: each item is unquoted on its own.
      items = splitList(raw.slice(1, -1))
    } else {
      const first = raw[0]
      const whole = (first === '"' || first === "'") && raw.length >= 2 && raw[raw.length - 1] === first
      items = splitList(whole ? unquote(raw) : raw)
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
