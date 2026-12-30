// Frozen pre-#9812 reference from main (78cff437b); export only applyRedaction.
// Intentionally independent of production patterns and replacement logic.
/**
 * Shared secret-redaction primitives.
 *
 * Single source of truth for the value-SHAPE patterns (#6029). Previously the
 * tool-broadcast sanitizer (ws-permissions.js) redacted by KEY NAME only, so a
 * secret embedded in a value under a benign key — e.g.
 * `{ command: 'export TOKEN=sk-ant-api03-…' }` or
 * `{ url: 'https://discord.com/api/webhooks/…' }` — was broadcast verbatim to
 * every subscribed client. The value patterns lived only in logger.js; this
 * module hoists them so the broadcast path and the logger share one definition.
 *
 * - `SENSITIVE_PATTERNS` / `API_KEY_PATTERNS` — the value-shape regexes.
 * - `redactValue(str)` — apply both pattern sets to a string (the logger's
 *   existing redaction behavior, hoisted verbatim).
 * - `SENSITIVE_KEY_NAMES` — the key-NAME set used by the broadcast sanitizer.
 */

// Why every loop below has a bound on its ITERATIONS. V8's regular-expression engine pushes one
// backtrack-stack entry for each iteration of a loop whose body can be of variable length (a group
// such as `(?:\\.[^"]*)`), and the stack is finite: a value of 3.5 million escapes (`"` followed
// by backslashes) made an unbounded `(?:\\.[^"]*)*` throw `RangeError: Maximum call stack size
// exceeded` out of `String.prototype.replace`. A run of one character class (`[^"\\\r\n]*`) pushes
// one entry for the whole run, whatever its length, so the RUNS stay unbounded and only the number
// of ITERATIONS is capped: ESC_MAX escapes after the first unit of a quoted value (so ESC_MAX + 1
// when that first unit is itself an escape, ESC_MAX when it is a plain character),
// PEM_DASH_ITER_MAX single dashes in one PEM body. At most that many entries are ever live, and a
// value of any length within the cap is redacted whole. redactValue and the logger's pass catch a
// throw anyway and mask everything (fail closed), but that is the second line: these bounds are
// the first.
const ESC_MAX = 65536
const PEM_DASH_ITER_MAX = 4096

// PEM private-key block (#9396): `-----BEGIN [label ]PRIVATE KEY-----`, a body, and the
// `-----END …-----` line, which is optional so a truncated block is redacted too. Real
// newlines and the JSON-escaped `\n` form both match. The body is any run of characters up to a
// real marker, `-----END ` or `-----BEGIN ` of any label (a certificate that follows ends it too);
// base64, the legacy `Proc-Type:` / `DEK-Info:` headers and an armor `Comment: a ----- b` line hold
// dashes and do not end it. A six-dash run before END gives its first dash to the body and
// ends at the second.
// The BEGIN marker counts unless a QUOTE follows it directly: `'`, `"` or a backtick (`\x60`). A marker
// quoted in code or docs (`k.includes('-----BEGIN PRIVATE KEY-----')`, a Markdown span, a grep
// argument) ends in a quote and is left alone with the text after it. Everything else after the marker
// matches, so no separator can leak a body: a real or escaped newline of any kind (`\n`, `\r\n`,
// `\u000a`, doubly escaped), a tab, a space (a key flattened onto one line), or the end of the input.
// That direction fails closed, on purpose: a whitelist of separators would leak on the one nobody
// listed. The over-redaction it accepts: a doubly escaped code literal (the marker followed by `\"`)
// is redacted to the next marker or the end of the input. A marker with nothing after it is replaced
// on its own, with an empty body: the marker is not a secret, and a body that followed it was
// discarded with the tail at a scan-window cut. The lookahead is one character.
// Accepted limit: a literal `-----END ` or `-----BEGIN ` inside an armor header line ends the body
// there, and the key body after it is then not redacted. A well-formed block never has one.
// A body with more than PEM_DASH_ITER_MAX dashes outside a marker (no real key has one) is
// redacted to the end of the input, never partly: the group after the loop takes the rest.
// Linear: the label run is at most 40 characters, so a start costs a constant; the body is an
// unrolled loop whose two branches begin with different characters (`[^-]` and `-(?!marker)`, a
// lookahead of at most nine characters), so there is one way to read it, and it cannot fail, so it
// is never re-read; a later start lies beyond the marker that ended it, or inside the rest that
// the swallow group took.
const PEM_MARKER = String.raw`----(?:END|BEGIN) `
const PEM_PRIVATE_KEY_SOURCE =
  String.raw`-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?!['"\x60])[^-]*(?:-(?!${PEM_MARKER})[^-]*){0,${PEM_DASH_ITER_MAX}}(?:-(?!${PEM_MARKER})[\s\S]*)?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----)?`

/**
 * The source of one quoted form of the value alternative. `plain` is one character the body takes
 * without ceremony (it excludes the delimiter, the backslash and a line break), `esc` is an
 * escape unit, `close` the closing delimiter.
 *
 *   open (plain|esc) plain* ( (esc plain*){0,ESC_MAX} (close|\\?$)  |  (esc plain*){ESC_MAX} \\[^\r\n]* )
 *
 * First branch: the value ends at its closing delimiter, or at the end of the input, where a lone
 * backslash (which `esc` cannot take: it needs a second character) goes with it. Second branch:
 * a value with more escapes than the first branch takes (ESC_MAX + 1 when its first unit is an
 * escape, ESC_MAX otherwise) is redacted to the end of its line, which is fail-closed: the rest
 * of the line goes with it, closing quote included.
 */
const quotedForm = (open, plain, esc, close) =>
  String.raw`${open}(?:${plain}|${esc})${plain}*(?:(?:${esc}${plain}*){0,${ESC_MAX}}(?:${close}|\\?$)|(?:${esc}${plain}*){${ESC_MAX}}\\[^\r\n]*)`

// Sensitive patterns to redact from strings.
//
// The key-name pattern below redacts the value after a secret-sounding key name. The key may be
// QUOTED (a JSON property: `{"token":"…"}`, or the same JSON inside a string, where each quote
// is escaped), and so may the value (#6630, #8416). A quoted value is redacted up to its closing
// quote, whatever its length and whatever it holds (#9396: a JSON service-account `private_key`
// is about 1700 characters), as long as it stays on one line: a line break ends the value.
//
// There is no bound on the LENGTH of a value, and none is needed for speed. Each form's body
// excludes its own delimiter (`"`, `'`, or the backslash of `\"`), and every start of that form
// carries that delimiter right before the body, so a scan that does not find its closing quote
// stops at the next start, or at a line break, or at the end of the input, and no later start lies
// inside it; a start's failed scan backtracks over at most ESC_MAX iterations (and over plain
// runs, one position each), and the scans of the starts of one form never overlap. The body is
// written as an unrolled loop (`plain* (escape plain*)*`) whose branches begin with different
// characters: one way to read it, no re-reading. Its iterations are what the stack counts (see
// ESC_MAX above). tests/redaction-bounded-time.test.js times the hostile shapes.
//
// A value that reaches the END OF THE INPUT with no closing quote is redacted to the end (`$`
// without the `m` flag), and so is one whose last character is a lone backslash (`\\?$`: an
// escape pair needs a second character, and the cut can fall right after the backslash).
// That is fail-safe, and it is what keeps the scan-window cut safe
// (REDACT_SCAN_MARGIN): the cut can land inside a quoted value that holds a space, and the
// fragment left in front of the cut is then redacted whole, however long it is. A value cut by
// a line break instead of the end of the input is not redacted past the break (the single-line
// rule); it falls through to the unquoted form, which needs 8 token characters.
//
// A PEM private-key block right after the key (`private_key: -----BEGIN …`, real newlines) is
// matched here as well, in front of the unquoted form, which would otherwise take only
// `-----BEGIN`, and the standalone PEM pattern could no longer find a start.
const SENSITIVE_PATTERNS = [
  // URL user-info: retain the scheme and user name; only the named group is secret.
  // User-info ends at the LAST '@' in the authority; the FIRST ':' starts the password.
  // Scheme-relative '//' must start a token: start of input, whitespace, a quote/backtick,
  // '(', '[', '{', '=' or '<'. No whitespace may follow '//', so '// note: x@y' stays prose;
  // a path's internal '//' has no token boundary and stays untouched.
  // Known limits: a raw '/', '?', '#' or '\\' in a password is not RFC-valid and is not
  // masked. A URL glued to a leading digit or '-', '.', '+', '_' is not masked either.
  // Linear: one start per scheme run; authority runs exclude '/', so later scheme or
  // scheme-relative starts cannot overlap a failed scan. The user run stops at the first
  // colon and the greedy password run backtracks only to the last '@', scanning each once.
  // Run before key assignments so a user named "password" keeps the URL formatting.
  /(?:(?<![A-Za-z0-9+._-])[A-Za-z][A-Za-z0-9+.-]*:|(?<![^\s"'`([{=<]))\/\/[^\s/:?#"<>`\\]*:(?<urlPassword>[^\s/?#"<>`\\]+)(?=@)/dg,
  // Bearer tokens in headers
  /Bearer\s+[A-Za-z0-9_\-./+=]{8,}/gi,
  // API tokens (base64url, UUID, hex) after common key names and the explicit
  // AWS secret environment assignment (#8416). The new alias has a word
  // boundary so a longer identifier ending in that name is not newly matched.
  new RegExp(
    String.raw`(?:token|password|secret|apiKey|api_key|authorization|credential|private_key|aws_secret_access_key|x-api-key)(?:\\?["'])?\s*[:=]\s*(?:` +
      quotedForm('"', String.raw`[^"\\\r\n]`, String.raw`\\.`, '"') +
      '|' + quotedForm(String.raw`\$'`, String.raw`[^'\\\r\n]`, String.raw`\\.`, "'") +
      '|' + quotedForm("'", String.raw`[^'\\\r\n]`, String.raw`\\.`, "'") +
      '|' + quotedForm(String.raw`\\"`, String.raw`[^\\\r\n]`, String.raw`\\(?!")`, String.raw`\\"`) +
      String.raw`|(?:\\?["'])?` + PEM_PRIVATE_KEY_SOURCE +
      String.raw`|(?:\\?["'])?[A-Za-z0-9_\-./+=]{8,}(?:\\?["'])?)`,
    'gi',
  ),
]

// JWT shape: `eyJ` + base64url, a dot, base64url, a dot, base64url, each segment at
// least 8 characters, the `eyJ` starting on a word boundary. This is matched by a scan
// rather than by one regex (`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`),
// so that the time taken is linear in the length of the text: the segments are maximal
// runs (the class holds no `.`), a candidate's outcome depends only on the runs that
// follow it, and the scan reads each run a bounded number of times, skipping the other
// candidates that share a failed candidate's first run. It reports exactly the spans
// the regex does (tests/redaction-bounded-time.test.js compares the two).
const JWT_SEGMENT_MIN = 8

function isWordChar(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
}

// The end of the base64url run starting at `i` ([A-Za-z0-9_-]).
function tokenRunEnd(s, i) {
  while (i < s.length) {
    const c = s.charCodeAt(i)
    if (!isWordChar(c) && c !== 45) break
    i++
  }
  return i
}

/**
 * First JWT span at or after `from`, as `[start, end]` (end exclusive), or null.
 * @param {string} s
 * @param {number} from
 * @returns {[number, number]|null}
 */
function findJwtSpan(s, from) {
  let p = s.indexOf('eyJ', from)
  while (p !== -1) {
    if (p === 0 || !isWordChar(s.charCodeAt(p - 1))) {
      const e1 = tokenRunEnd(s, p + 3)
      if (e1 - (p + 3) >= JWT_SEGMENT_MIN && s.charCodeAt(e1) === 46) {
        const e2 = tokenRunEnd(s, e1 + 1)
        if (e2 - (e1 + 1) >= JWT_SEGMENT_MIN && s.charCodeAt(e2) === 46) {
          const e3 = tokenRunEnd(s, e2 + 1)
          if (e3 - (e2 + 1) >= JWT_SEGMENT_MIN) return [p, e3]
        }
      }
      // Every later `eyJ` inside this first run sees the same runs after it.
      p = s.indexOf('eyJ', Math.max(p + 1, e1))
    } else {
      p = s.indexOf('eyJ', p + 1)
    }
  }
  return null
}

/**
 * The JWT matcher, shaped like a global RegExp for the two ways the patterns are
 * used: `string.replace(pattern, '[REDACTED]')` (the replacement is literal text)
 * and the `lastIndex` / `exec` loop in the logger's escape-aware pass.
 */
const JWT_PATTERN = {
  global: true,
  lastIndex: 0,
  exec(s) {
    s = String(s)
    const span = findJwtSpan(s, this.lastIndex)
    if (!span) {
      this.lastIndex = 0
      return null
    }
    this.lastIndex = span[1]
    const match = [s.slice(span[0], span[1])]
    match.index = span[0]
    match.input = s
    return match
  },
  test(s) {
    return findJwtSpan(String(s), 0) !== null
  },
  [Symbol.replace](s, replacement) {
    s = String(s)
    let out = ''
    let last = 0
    for (let span = findJwtSpan(s, 0); span; span = findJwtSpan(s, last)) {
      out += s.slice(last, span[0]) + replacement
      last = span[1]
    }
    return last === 0 ? s : out + s.slice(last)
  },
}

// Provider API key patterns (#2961). These run separately so we can emit a
// bare "[REDACTED]" regardless of any surrounding key/value syntax — the raw
// key often appears mid-sentence in stderr (e.g., "invalid api key sk-...").
// Length floors are tuned to avoid false positives on short identifiers like
// product SKUs or the literal word "AIzawa".
const API_KEY_PATTERNS = [
  // Anthropic: sk-ant-api03-... (checked before generic sk- so the longer
  // prefix wins). Real keys are well over 40 trailing chars.
  /sk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{40,}/g,
  // OpenAI project-scoped keys: sk-proj-... (typically 40+ chars after prefix)
  /sk-proj-[A-Za-z0-9_-]{40,}/g,
  // OpenAI legacy secret keys: sk- followed by 40+ chars. Must not match
  // sk-ant- / sk-proj- (already handled above) — negative lookahead keeps
  // them from being partially redacted.
  /sk-(?!ant-|proj-)[A-Za-z0-9]{40,}/g,
  // Recognised credential prefixes carry no leading \b (#8416): a token right after a
  // word character or a literal `\n` is still a credential; the length floors keep short identifiers
  // readable. A word ending in `sk-` (`task-`, `disk-`, `risk-`) followed by 40+ alphanumerics IS masked,
  // on purpose: conservative, and edited-input refuses an edit of such text (fail-closed).
  // Google API keys: AIza + exactly 35 chars of [A-Za-z0-9_-].
  // The lookahead stops a match running into a longer alphanumeric run (e.g., AIzawa…).
  // It replaces a trailing \b, which cannot hold after a key whose last char is `-`.
  /AIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_])/g,
  // #5358: JWTs (incl. claude/OAuth bearer JWTs printed without a "Bearer"/key
  // marker). header.payload.signature, each base64url; the header always starts
  // `eyJ` (base64 of `{"`), which makes this specific enough to avoid matching
  // ordinary dotted tokens. Length floors keep it off short `a.b.c` strings.
  // Matched by a linear scan rather than a regex: see JWT_PATTERN above.
  JWT_PATTERN,
  // #5413: Discord webhook URLs. The token segment after the numeric webhook
  // id grants post/edit/delete on the channel, so the URL is a credential.
  // Covers discordapp.com (legacy), ptb/canary builds, and optional /vN/ API
  // version segments; anything after the token (e.g. /messages/<id>) is left
  // intact. Real webhook tokens are 60+ chars; the 20 floor keeps doc
  // placeholders like .../webhooks/123/abc readable while catching any
  // plausible real token.
  /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]{20,}/g,
  // #8416: classic GitHub personal access tokens: ghp_ + 36 alphanumeric
  // characters. The trailing boundary rejects longer identifiers; there is no leading one, so a
  // token after a word character or a literal backslash-n is still masked.
  /ghp_[A-Za-z0-9]{36}\b/g,
  // #9396: a PEM private-key block with no key name in front of it (see PEM_PRIVATE_KEY_SOURCE).
  new RegExp(PEM_PRIVATE_KEY_SOURCE, 'g'),
  // OpenRouter: sk-or-v1-<64 hex> (#9579). The generic sk- rule above needs an
  // alphanumeric right after `sk-`, so it never matched these. Appended (not
  // inserted) so the bounded-time table's index-keyed rows stay aligned.
  /sk-or-(?:v\d+-)?[A-Za-z0-9_-]{32,}/g,
  // #9130: the Google and classic-token shapes again, with no check after the token, so one
  // followed by `_`, a letter or a digit (a tool name such as `mcp__<token>__tool`) is masked too.
  // They are separate from the bounded entries above, and last, so they never take the start of
  // something an earlier entry masks: by now every credential those entries match is already the
  // marker, whose brackets end any run of these characters. They can only add masking. In a longer
  // run of such characters the token-length part is masked and the rest is left. Known limit: two
  // shapes that only these two entries match, glued with no separator, can still leave the second
  // one's body readable (it was readable before too).
  /AIza[A-Za-z0-9_-]{35}/g,
  /ghp_[A-Za-z0-9]{36}/g,
]

export function applyRedaction(msg) {
  let result = msg
  for (const pattern of SENSITIVE_PATTERNS) {
    result = result.replace(pattern, (match, ...captures) => {
      const groups = captures.at(-1)
      if (groups?.urlPassword !== undefined) {
        return match.slice(0, match.length - groups.urlPassword.length) + '[REDACTED]'
      }
      // Keep the key name, redact the value
      const colonIdx = match.indexOf(':')
      const eqIdx = match.indexOf('=')
      const sepIdx = colonIdx >= 0 ? (eqIdx >= 0 ? Math.min(colonIdx, eqIdx) : colonIdx) : eqIdx
      if (sepIdx >= 0) {
        return match.slice(0, sepIdx + 1) + ' [REDACTED]'
      }
      // For Bearer tokens
      if (match.startsWith('Bearer')) return 'Bearer [REDACTED]'
      return '[REDACTED]'
    })
  }
  for (const pattern of API_KEY_PATTERNS) {
    result = result.replace(pattern, '[REDACTED]')
  }
  return result
}
