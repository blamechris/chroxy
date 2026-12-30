/**
 * #6976: argument syntax for an MCP prompt run as a slash command on the
 * Anthropic-compatible (BYOK) provider: `/mcp__<server>__<prompt> ...`.
 *
 * The convention, stated once:
 *
 *  - One declared argument: the whole text after the command is its value,
 *    exactly as before. Nothing is parsed.
 *  - No declared arguments: trailing text is refused; without text nothing is passed.
 *  - Two or more declared arguments: whitespace-separated `name=value` pairs.
 *    A value may be quoted with double or single quotes to hold spaces; inside
 *    double quotes `\"` is a quote (single quotes have no escape). `name=` is
 *    an explicit empty value. `=` inside a value is literal.
 *  - Two or more, and no token is `name=` for a declared name: the whole text
 *    goes to the first declared argument, as before, so a call that worked
 *    keeps working. The required check below still applies.
 *  - Errors (no prompts/get call is made): an undeclared name, a name given
 *    twice, an unterminated quote, bare words mixed with pairs, a required
 *    argument missing or empty.
 *
 * One linear pass over the text, no recursion, no regular expression applied
 * to the whole input.
 */

function isSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v'
}

function validName(arg) {
  return typeof arg?.name === 'string' && arg.name.trim() ? arg.name : null
}

/**
 * Split text into tokens in one pass. A token is either a bare word or a
 * `name=value` pair; a pair whose value is malformed carries `problem`, which
 * is reported only if the pair turns out to be meant as a pair (its name is
 * declared) so plain text that happens to contain `x="` still falls back.
 */
function tokenize(text) {
  const tokens = []
  const n = text.length
  let i = 0
  while (i < n) {
    if (isSpace(text[i])) { i += 1; continue }
    const start = i
    while (i < n && !isSpace(text[i]) && text[i] !== '=') i += 1
    if (i >= n || isSpace(text[i]) || i === start) {
      // No `=` after a non-empty name: a bare word (or one starting with `=`).
      while (i < n && !isSpace(text[i])) i += 1
      tokens.push({ kind: 'bare', text: text.slice(start, i) })
      continue
    }
    const name = text.slice(start, i)
    i += 1 // the `=`
    const quote = text[i] === '"' || text[i] === "'" ? text[i] : null
    if (!quote) {
      const vStart = i
      while (i < n && !isSpace(text[i])) i += 1
      tokens.push({ kind: 'pair', name, value: text.slice(vStart, i) })
      continue
    }
    i += 1 // opening quote
    let value = ''
    let closed = false
    while (i < n) {
      const ch = text[i]
      if (quote === '"' && ch === '\\' && text[i + 1] === '"') { value += '"'; i += 2; continue }
      if (ch === quote) { closed = true; i += 1; break }
      value += ch
      i += 1
    }
    if (!closed) {
      tokens.push({ kind: 'pair', name, value, problem: 'unterminated' })
      continue
    }
    if (i < n && !isSpace(text[i])) {
      while (i < n && !isSpace(text[i])) i += 1
      tokens.push({ kind: 'pair', name, value, problem: 'trailing' })
      continue
    }
    tokens.push({ kind: 'pair', name, value })
  }
  return tokens
}

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

// Set an own, enumerable key even for names like `__proto__` (main passed such a
// name like any other, as a computed key), and never read an inherited one.
function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true })
}

const MAX_ECHO = 40 // characters of any one echoed name or typed word
const MAX_PROMPT_ECHO = 120 // characters of the prompt name in the expected form
const MAX_LISTED = 8 // names listed in "declared:", the form and "required:"

// Text echoed from the MCP server or the typed line is shown to a person: control,
// zero-width and bidirectional-override characters become `?`. Compared by code,
// not by a pattern: no existing helper replaces (they strip, and sit in a
// worktree module).
// Surrogates and the tag block are two UTF-16 units each and are left alone.
function isHiding(code) {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x00ad || code === 0x061c ||
    code === 0x180e || (code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) || (code >= 0x2066 && code <= 0x206f) ||
    code === 0xfeff || (code >= 0xfff9 && code <= 0xfffb)
}

// A name that can be typed as `name=value`: no whitespace and no `=`.
function typable(name) {
  for (let i = 0; i < name.length; i += 1) if (name[i] === '=' || isSpace(name[i])) return false
  return true
}

function clip(s, max = MAX_ECHO) {
  const clipped = s.length > max
  const head = clipped ? s.slice(0, max) : s
  let out = ''
  for (let i = 0; i < head.length; i += 1) out += isHiding(head.charCodeAt(i)) ? '?' : head[i]
  return clipped ? `${out}...` : out
}

function listNames(names, sep, render = (n) => n) {
  const shown = names.slice(0, MAX_LISTED).map((n) => render(clip(n))).join(sep)
  return names.length > MAX_LISTED ? `${shown}${sep}and ${names.length - MAX_LISTED} more` : shown
}

// Upper bound on one error message: the problem sentence (<= ~600 characters:
// a clipped word plus the capped "declared:" list) plus the expected form (<= ~1000:
// the prompt name, the capped form and the capped required list). Pinned below
// 2,000 by the test with thousands of long declared names.
function usageLine(prefixedName, declared) {
  const form = listNames(declared.map((a) => a.name), ' ', (n) => `${n}=...`)
  const required = declared.filter((a) => a.required === true).map((a) => a.name)
  return `Expected form: /${clip(String(prefixedName), MAX_PROMPT_ECHO)} ${form}${required.length ? ` (required: ${listNames(required, ', ')})` : ''}`
}

/**
 * @param {string} text the text after the command (already trimmed)
 * @param {Array<{name: string, description?: string, required?: boolean}>} declaredArgs
 * @param {string} prefixedName `mcp__<server>__<prompt>`, for error messages
 * @returns {{ ok: true, args: Record<string, string> | undefined } | { ok: false, error: string }}
 */
export function parseMcpPromptArguments(text, declaredArgs, prefixedName) {
  const raw = Array.isArray(declaredArgs) ? declaredArgs : []
  const text_ = typeof text === 'string' ? text : ''
  const declared = []
  const seen = new Set()
  const byName = new Map()
  for (const a of raw) {
    const name = validName(a)
    if (name === null) continue
    // A repeated name is required if ANY of its declarations is.
    if (seen.has(name)) {
      if (a.required === true) byName.get(name).required = true
      continue
    }
    seen.add(name)
    const entry = { name, required: a.required === true }
    byName.set(name, entry)
    declared.push(entry)
  }

  if (declared.length === 0 && text_.trim()) {
    return { ok: false, error: `This prompt takes no arguments. Run /${clip(String(prefixedName), MAX_PROMPT_ECHO)} without trailing text` }
  }

  if (declared.length < 2) {
    // Unchanged behaviour: the whole text is the first declared argument's value.
    const first = validName(raw[0])
    return { ok: true, args: first && text_ ? { [first]: text_ } : undefined }
  }

  const fail = (problem) => ({ ok: false, error: `${problem}. ${usageLine(prefixedName, declared)}` })
  const names = declared.map((a) => a.name)
  const tokens = tokenize(text_)
  const named = tokens.some((t) => t.kind === 'pair' && seen.has(t.name))

  let args = {}
  if (!named) {
    if (text_) setOwn(args, declared[0].name, text_)
  } else {
    for (const t of tokens) {
      if (t.kind === 'bare') {
        return fail(`"${clip(t.text)}" is not a name=value pair; a prompt with several arguments takes name=value pairs once one is given${typable(declared[0].name) ? `. To pass all the text as one value, quote it: ${clip(declared[0].name)}="..."` : ''}`)
      }
      if (!seen.has(t.name)) {
        return fail(`"${clip(t.name)}" is not an argument of this prompt (declared: ${listNames(names, ', ')})`)
      }
      if (t.problem === 'unterminated') return fail(`The quoted value for "${clip(t.name)}" is missing its closing quote`)
      if (t.problem === 'trailing') return fail(`Text follows the closing quote of the value for "${clip(t.name)}"; separate pairs with a space`)
      if (hasOwn(args, t.name)) return fail(`"${clip(t.name)}" is given more than once`)
      setOwn(args, t.name, t.value)
    }
  }

  for (const a of declared) {
    if (!a.required) continue
    if (!hasOwn(args, a.name)) return fail(`The required argument "${clip(a.name)}" is missing`)
    if (args[a.name] === '') return fail(`The required argument "${clip(a.name)}" is empty`)
  }
  if (Object.keys(args).length === 0) args = undefined
  return { ok: true, args }
}
