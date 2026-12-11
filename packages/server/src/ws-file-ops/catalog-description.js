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

export function descriptionFromHead(content) {
  let text = String(content)
  if (text.startsWith(BYTE_ORDER_MARK)) text = text.slice(1)
  const lines = text.split(/\r?\n/)
  let start = 0
  while (start < lines.length && lines[start].trim() === '') start++
  if (start >= lines.length || lines[start].trimEnd() !== '---') {
    return firstBodyLine(lines, 0).slice(0, DESCRIPTION_MAX_CHARS)
  }
  let end = -1
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trimEnd()
    if (t === '---' || t === '...') { end = i; break }
  }
  if (end === -1) return ''
  // A header value that is only a rule line is as unusable as an empty one.
  const rawHeader = headerDescription(lines.slice(start + 1, end))
  const fromHeader = RULE_LINE.test(rawHeader) ? '' : rawHeader
  const description = fromHeader || firstBodyLine(lines, end + 1)
  return description.slice(0, DESCRIPTION_MAX_CHARS)
}
