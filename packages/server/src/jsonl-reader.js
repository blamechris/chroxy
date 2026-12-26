import { statSync, existsSync, readdirSync, realpathSync } from 'fs'

import { join } from 'path'
import { claudeProjectsDir } from './utils/claude-config-dir.js'
import { constants as fsConstants } from 'fs'
import { openNoFollow } from './ws-file-ops/open-nofollow.js'
import { createReadLimiter, ReadLimitError } from './utils/read-limiter.js'

// Wire cap for a transcript read: the MOST RECENT 500 parsed messages. This is
// the JSONL path's OWN truncation, entirely separate from the ring buffer's
// (#7484) — a caller that reports `isHistoryTruncated()` alongside a JSONL slice
// is describing a collection it never sent. Exported so callers and tests name
// the same number instead of re-deriving it.
export const MAX_MESSAGES = 500

// Byte ceiling for a single transcript read. The wire replay is capped at
// MAX_MESSAGES frames, but the file read itself was previously unbounded — a
// caller (including a bound client via the read-only transcript endpoint, #6860)
// could trigger a full-file buffer of an arbitrarily large JSONL. Files larger
// than this are read from the TAIL only (most-recent activity), so the result is
// gracefully truncated to recent history rather than crashing or buffering the
// whole file. 25MB comfortably fits even long real transcripts while bounding
// worst-case memory. Overridable per-call for tests.
export const MAX_TRANSCRIPT_BYTES = 25 * 1024 * 1024

// One read() call asks for at most this much, so a cancelled read stops within a
// step (see readConversationTranscriptStrictAsync).
const READ_STEP_BYTES = 4 * 1024 * 1024

// Admission for every transcript read in the daemon (see readTranscriptCore).
export const transcriptReadLimiter = createReadLimiter({ maxConcurrent: 4, maxPerClient: 2, maxQueued: 32 })

/**
 * Encode a cwd into the directory name Claude Code uses under
 * `~/.claude/projects/` — the ONE implementation of this mapping (#7283).
 *
 * Every non-alphanumeric character becomes `-`, which is what Claude Code
 * writes: 88 project directories on a macOS host contained nothing outside
 * `[A-Za-z0-9-]` (`~/.codex/sessions` -> `-Users-<u>--codex-sessions`), and the
 * Windows host's `A:\tmp` became `A--tmp`. This used to replace only `/`,
 * which produced a directory that cannot exist for any cwd with a dot,
 * underscore, space, drive letter or backslash — every `.claude/worktrees/*`
 * session among them — so transcript reads silently found nothing. A second
 * encoder (`slugifyCwd` in transcript-tasks.js) had the right rule; the two
 * are now this one function.
 *
 * Not verified: whether Claude Code shortens very long keys. The longest key
 * observed on disk was 120 characters.
 *
 * e.g. '/Users/alice/projects/my.repo' -> '-Users-alice-projects-my-repo'
 * @param {string} cwd
 * @returns {string}
 */
export function encodeProjectPath(cwd) {
  // No String() coercion: a non-string cwd must THROW, not become a
  // `projects/null` key. getFullHistoryAsync relies on that throw to log the
  // failure before it falls back to the ring buffer.
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

// The NATIVE realpath, never the JS one (#8978). Exported so a test can pin it.
export const PROJECT_CWD_REALPATH = realpathSync.native

/**
 * The form of `cwd` claude records when it names a project directory (#8978).
 *
 * On Windows the JS `realpathSync` keeps 8.3 short names
 * (`C:\WINDOWS\SERVIC~1\...`) while claude records the long form, so encoding
 * a short-form cwd names a project directory that does not exist. The native
 * realpath expands them. On other platforms the path is returned unchanged:
 * this must not start resolving symlinks that claude's own key does not.
 * A path that cannot be resolved (missing, unreadable) is returned as given.
 *
 * @param {string} cwd
 * @param {{ realpath?: (p: string) => string, platform?: string }} [opts]
 * @returns {string}
 */
export function canonicalProjectCwd(cwd, { realpath = PROJECT_CWD_REALPATH, platform = process.platform } = {}) {
  if (platform !== 'win32' || typeof cwd !== 'string') return cwd
  try {
    return realpath(cwd)
  } catch {
    return cwd
  }
}

/**
 * The project directory name for `cwd`: its canonical form (see
 * {@link canonicalProjectCwd}) run through {@link encodeProjectPath}. Use this
 * wherever a slug is derived from a path that may be an 8.3 short form.
 * @param {string} cwd
 * @param {Parameters<typeof canonicalProjectCwd>[1]} [opts]
 * @returns {string}
 */
export function projectSlug(cwd, opts) {
  return encodeProjectPath(canonicalProjectCwd(cwd, opts))
}

/**
 * Best-effort decode of a project directory name back to a filesystem path.
 * LOSSY: `-` stands for any non-alphanumeric character (see encodeProjectPath),
 * so this only tries the all-slashes reading and returns it when that
 * directory exists — `-Users-x-my-repo` decodes to `/Users/x/my/repo`, never
 * `/Users/x/my-repo`. Callers prefer the `cwd` recorded in the transcript and
 * use this only as a fallback label. Returns null when the guess does not exist.
 */
export function decodeProjectPath(encoded) {
  const decoded = encoded.replace(/-/g, '/')
  try {
    if (existsSync(decoded) && statSync(decoded).isDirectory()) return decoded
  } catch { /* path doesn't exist */ }
  return null
}

/**
 * Resolve the JSONL file path for a conversation.
 * @param {string} cwd - Working directory the conversation was started in
 * @param {string} conversationId - UUID of the conversation
 * @param {Record<string, string|undefined>} [env] - env claude runs with; its
 *   `CLAUDE_CONFIG_DIR` (when valid) picks the projects root, else `~/.claude`
 * @param {Parameters<typeof canonicalProjectCwd>[1]} [slugOpts] - test seam for the cwd canonicaliser
 * @returns {string} Absolute path to the JSONL file
 */
export function resolveJsonlPath(cwd, conversationId, env = process.env, slugOpts) {
  const encoded = projectSlug(cwd, slugOpts)
  return join(claudeProjectsDir(env), encoded, `${conversationId}.jsonl`)
}

/**
 * The directory claude keeps its per-project transcripts in:
 * `<CLAUDE_CONFIG_DIR or ~/.claude>/projects`. An unset or empty override falls
 * back to `~/.claude`, matching claude.
 * @param {Record<string, string|undefined>} [env] - env claude runs with
 * @returns {string}
 */
export function resolveClaudeProjectsDir(env = process.env) {
  return claudeProjectsDir(env)
}

/**
 * Has Claude Code persisted a transcript for this conversation id? (#8239)
 *
 * Answers `true` / `false` ONLY when it could actually look. `claude` writes
 * `<id>.jsonl` on the first turn, not at launch, so a session that never
 * completed a turn has no file for the id it was launched with, and resuming
 * that id is rejected ("No conversation found"). The caller uses `false` to
 * spawn fresh instead.
 *
 * Fail-safe: "could not check" is NOT "nothing to resume". An unusable
 * argument, or a read error other than "does not exist", answers `true`, which
 * is today's behaviour (resume), so a probe failure can never abandon a real
 * conversation.
 *
 * The expected directory (`encodeProjectPath(cwd)`) is tried first; if the
 * file is not there every directory under the projects root is tried, so a
 * project-key derivation that differs from Claude Code's cannot read as
 * "never persisted".
 *
 * The projects root is `<CLAUDE_CONFIG_DIR or ~/.claude>/projects`, taken from
 * `env` (default `process.env`). Pass the env the claude child is spawned with:
 * claude honours `CLAUDE_CONFIG_DIR` from ITS environment, so a probe that
 * looks anywhere else would read a real conversation as "never persisted".
 *
 * @param {string} cwd - the directory claude was launched in (real path)
 * @param {string} conversationId
 * @param {Record<string, string|undefined>} [env] - env claude runs with
 * @param {Parameters<typeof canonicalProjectCwd>[1]} [slugOpts] - test seam for the cwd canonicaliser
 * @returns {boolean}
 */
export function hasPersistedTranscript(cwd, conversationId, env = process.env, slugOpts) {
  // The id becomes a path segment; real ids are UUIDs. Anything else cannot be
  // looked up safely, so do not claim the transcript is absent.
  if (typeof conversationId !== 'string' || !/^[A-Za-z0-9-]+$/.test(conversationId)) return true
  if (typeof cwd !== 'string') return true
  const fileName = `${conversationId}.jsonl`
  const projectsDir = resolveClaudeProjectsDir(env)
  try {
    statSync(join(projectsDir, projectSlug(cwd, slugOpts), fileName))
    return true
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return true
  }
  let dirs
  try {
    dirs = readdirSync(projectsDir)
  } catch (err) {
    return !(err?.code === 'ENOENT' || err?.code === 'ENOTDIR')
  }
  for (const dir of dirs) {
    try {
      statSync(join(projectsDir, dir, fileName))
      return true
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return true
    }
  }
  return false
}

/**
 * Get the modification time of a JSONL file.
 * @param {string} filePath - Absolute path to the JSONL file
 * @returns {number|null} mtime in ms since epoch, or null if file doesn't exist
 */
export function getJsonlMtime(filePath) {
  try {
    return statSync(filePath).mtimeMs
  } catch {
    return null
  }
}

/**
 * Harness-written `user` string entries that no person typed (#8951): background
 * task results, CI monitor events, injected reminders, local-command wrappers and
 * their output. Mirrors the runner's MACHINE_PROSE
 * (docs/reports/harness-evals/runner/trialkit/extract.py). The scanner and search
 * previews share it through `promptPreview`.
 */
const MACHINE_PROSE_PREFIXES = [
  '<task-notification>',
  '<ci-monitor-event',
  '<system-reminder>',
  '<command-name>',
  '<command-message>',
  '<local-command-stdout>',
  '<local-command-stderr>',
  '<local-command-caveat>',
  // Bash mode (`!cmd`): the command and its output are recorded as wrapped strings.
  '<bash-input>',
  '<bash-stdout>',
  '<bash-stderr>',
  '<command-args>',
]

// Opening tag names from MACHINE_PROSE_PREFIXES, for block stripping (#9546).
const INJECTED_TAGS = MACHINE_PROSE_PREFIXES.map((p) => p.slice(1).replace(/>$/, ''))
const INJECTED_SCAN_CHARS = 64 * 1024

/**
 * True when a string-content `user` entry is a prompt a person typed.
 * `isMeta`, `isCompactSummary` and `isSidechain` entries are excluded by flag
 * (a sidechain's string "prompt" is a subagent's Task prompt, written into the same
 * file by older Claude Code versions, not something the person typed; the runner's
 * extractor skips them too); the rest by the wrapper the harness puts at the start.
 */
export function isTypedPromptString(entry, content) {
  if (typeof content !== 'string') return false
  if (entry.isMeta === true || entry.isCompactSummary === true || entry.isSidechain === true) return false
  const text = content.trim()
  if (!text) return false
  return !MACHINE_PROSE_PREFIXES.some((p) => text.startsWith(p))
}

/**
 * Remove the wrapper blocks the harness injects into a user turn
 * (`<system-reminder>…</system-reminder>` and the other MACHINE_PROSE tags), at
 * the start, the end or the middle of the text. What a person typed alongside
 * them survives. Only a CLOSED block is removed; an unclosed one is left for the
 * caller's prefix check. An opener is `<tag>` or `<tag` + whitespace + anything
 * up to the next `>`; its block ends at the first `</tag>` after it. Input is cut
 * first, and the scan is linear: each failed search (no `>` ahead, no closing tag
 * ahead) is remembered, because it can only fail again from any later start, so a
 * run of unterminated openers costs one search, not one per opener. (#9546)
 * @param {string} text
 * @returns {string} the remaining text, trimmed
 */
export function stripInjectedBlocks(text) {
  return removeInjectedBlocks(text).trim()
}

// Keep indentation intact until callers have scanned Markdown context.
export function removeInjectedBlocks(text) {
  const src = text.slice(0, INJECTED_SCAN_CHARS)
  let out = ''
  let copied = 0 // src[0, copied) is already in `out` or dropped
  let from = 0
  let gt = -2 // cached position of the next '>' at or after `from`; -1 = none left
  const noClose = new Set()
  for (;;) {
    const lt = src.indexOf('<', from)
    if (lt < 0) break
    from = lt + 1
    const tag = INJECTED_TAGS.find((t) => src.startsWith(t, lt + 1))
    if (!tag) continue
    const after = lt + 1 + tag.length
    const c = src[after]
    let openEnd // index of the opener's '>'
    if (c === '>') {
      openEnd = after
    } else if (c !== undefined && /\s/.test(c)) {
      if (gt === -2 || (gt >= 0 && gt < after)) gt = src.indexOf('>', after)
      if (gt < 0) continue
      openEnd = gt
    } else {
      continue
    }
    if (noClose.has(tag)) continue
    const close = `</${tag}>`
    const at = src.indexOf(close, openEnd + 1)
    if (at < 0) {
      noClose.add(tag)
      continue
    }
    out += src.slice(copied, lt)
    copied = from = at + close.length
  }
  return out + src.slice(copied)
}

// Harness sections injected as a user turn with no wrapper tag (#9923). Only a
// heading line with an unambiguous machine-written shape is matched, including
// later in a turn; a user's own `# My plan` is never touched.
// Find candidates with leading spaces; blockMarkerStart validates indentation.
const SKILLS_HEADING_RE = /^ *# User skills[ \t]*\n\s*The following\b/m
// Codex's injected AGENTS.md section.
const AGENTS_HEADING_RE = /^# AGENTS\.md instructions\b/

/** True when `text` starts with a harness-injected section that no person typed. */
export function isInjectedHeading(text) {
  const marker = firstBlockMarkerText(text.replace(/\r\n?/g, '\n'))
  return SKILLS_HEADING_RE.exec(marker)?.index === 0 || AGENTS_HEADING_RE.test(marker)
}

// Markers at a validated block start: a list item, heading, bold lead, quote,
// fence, table, rule, HTML, image or link. Indented content is handled separately.
const LISTING_LINE_RE = /^(?:(?:[-*+\u2022]|\d+[.)])\s|#{1,6}\s|\*\*|>|`|~{3,}|\||(?:---|_{3,}|={3,})(?:\s|$)|<!--|<\/?[a-zA-Z][a-zA-Z0-9-]*(?:[ \t/>]|$)|!\[|\[)/

// CommonMark block markers allow at most three leading spaces. A leading tab
// reaches at least column four, so it also marks indented code.
function blockMarkerStart(line) {
  let start = 0
  while (line[start] === ' ') {
    if (++start > 3) return -1
  }
  return line[start] === '\t' ? -1 : start
}

// Skip blank lines without erasing indentation on the first content line.
function firstBlockMarkerText(text) {
  const first = text.search(/\S/)
  if (first < 0) return ''
  const line = text.slice(text.lastIndexOf('\n', first) + 1)
  const start = blockMarkerStart(line)
  return start < 0 ? '' : line.slice(start)
}

// Read a fence run without regex backtracking over long lines.
function fenceMarker(line) {
  const start = blockMarkerStart(line)
  if (start < 0) return null
  const char = line[start]
  if (char !== '`' && char !== '~') return null
  let end = start
  while (line[end] === char) end++
  const length = end - start
  return length >= 3 ? { char, length, end } : null
}

/**
 * Remove harness-injected skills sections, keeping the person's words before
 * and after them; '' when nothing remains. A skills listing can hold
 * blank lines, nested headings, paragraphs and numbered lists, so a blank line
 * alone does not end it. One pass over the lines: at a blank line, look at the
 * next non-blank line. If it is listing content (see LISTING_LINE_RE), or it is
 * the paragraph that follows a heading, the listing goes on; otherwise it ends
 * there and the following text is kept. Fenced code and HTML comments keep their
 * internal blank lines and paragraphs inside the listing. A plain paragraph
 * after a blank line is indistinguishable from typed words: preserving the
 * latter can still leak the former without a boundary supplied by the producer.
 * An AGENTS.md block has no end marker this code can anchor on (Codex delivers it as a
 * message of its own, and the Codex preview skips it whole), so the whole turn
 * is treated as injected. CRLF and CR line endings are normalized first.
 */
export function dropInjectedSection(text) {
  text = text.replace(/\r\n?/g, '\n')
  if (AGENTS_HEADING_RE.test(firstBlockMarkerText(text))) return ''
  // Find headings once, rather than searching the remaining suffix per line.
  const headings = new Set()
  for (const m of text.matchAll(new RegExp(SKILLS_HEADING_RE, 'gm'))) {
    if (blockMarkerStart(m[0]) >= 0) headings.add(m.index)
  }
  if (headings.size === 0) return text
  const lines = text.split('\n')
  const kept = []
  let inListing = false
  let fence = null
  let inComment = false
  let prevHeading = false // the last non-blank line was a heading
  let sawBlank = false
  let offset = 0 // index in `text` of lines[i]
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const start = offset
    const markerStart = blockMarkerStart(line)
    const marker = markerStart < 0 ? '' : line.slice(markerStart)
    offset += line.length + 1
    if (!fence && !inComment && headings.has(start)) {
      inListing = true
      prevHeading = false
      sawBlank = false
    }
    // Track context from the start of the turn: examples in the person's own
    // fences or comments must not activate a listing.
    if (fence) {
      const close = fenceMarker(line)
      if (close && close.char === fence.char && close.length >= fence.length && /^[ \t]*$/.test(line.slice(close.end))) fence = null
      if (!inListing) kept.push(line)
      continue
    }
    if (inComment) {
      inComment = !line.includes('-->')
      if (!inListing) kept.push(line)
      continue
    }
    if (inListing) {
      if (line.trim() === '') {
        sawBlank = true
        continue
      }
      // Indented continuations and code belong to the listing, but code cannot
      // act as a heading that also absorbs the following unindented paragraph.
      if (sawBlank && !prevHeading && markerStart === 0 && !LISTING_LINE_RE.test(marker)) {
        inListing = false
      } else {
        sawBlank = false
        prevHeading = /^#{1,6}\s/.test(marker)
      }
    }
    const open = fenceMarker(line)
    // CommonMark forbids backticks in a backtick fence's info string;
    // inline triple-backtick code must not swallow the rest of the turn.
    if (open && (open.char !== '`' || !line.includes('`', open.end))) {
      fence = open
    } else {
      // Only a line-start comment opens context; literal syntax in prose or
      // inline code has no effect. The first close ends it, without reopening.
      // Search from the opener's dashes so <!--> also closes immediately.
      if (markerStart >= 0 && line.startsWith('<!--', markerStart)) inComment = !line.includes('-->', markerStart + 2)
    }
    if (!inListing) kept.push(line)
  }
  return kept.join('\n').trim()
}

// `<pasted_content …>` / `</pasted_content>`, attributes in any order. `[^<>]*`
// cannot run past the next `<`, so a failed match costs only the distance to it
// and a scan of the whole text stays linear. Limitation: an attribute value that
// itself contains `>` ends the opener early (the rest of the value stays in the
// text); the harness writes short ids, so this is not handled.
const PASTE_TAG_RE = /<(\/?)pasted_content(?:\s[^<>]*)?>/g
// Outside text shorter than this (or with no letter or digit) does not describe
// the turn on its own, so the paste is appended to it.
const MIN_OUTSIDE_CHARS = 12

/**
 * The person's words from a turn that may contain `<pasted_content>` wrappers
 * (#9923). Unlike injected blocks a paste is the person's own text, so the
 * wrapper tags are dropped and the content kept. Only a properly closed
 * `<pasted_content …>…</pasted_content>` pair groups pasted text. Unmatched
 * opener and closer tokens are also removed, keeping the surrounding words
 * even when no closed pair exists (#9962). Pairs nest and repeat.
 * Text outside the pastes wins when it is
 * informative (12+ characters with a letter or digit); otherwise it is joined,
 * outside first, with the pasted text. A turn that is only paste yields the
 * pasted text. Linear: one regex pass over the tags and a stack to pair them.
 * Unmatched tag tokens are removed from the result.
 * @param {string} text
 * @returns {string} the unwrapped text, trimmed
 */
export function unwrapPastedContent(text) {
  if (!text.includes('pasted_content')) return text.trim()
  const tags = []
  const stack = []
  PASTE_TAG_RE.lastIndex = 0
  let m
  while ((m = PASTE_TAG_RE.exec(text)) !== null) {
    const tag = { index: m.index, end: m.index + m[0].length, close: m[1] === '/', paired: false }
    if (tag.close) {
      if (stack.length > 0) {
        stack.pop().paired = true
        tag.paired = true
      }
    } else {
      stack.push(tag)
    }
    tags.push(tag)
  }
  const outside = []
  const inside = []
  let depth = 0
  let last = 0
  const emit = (to) => {
    const seg = text.slice(last, to).trim()
    if (seg) (depth > 0 ? inside : outside).push(seg)
  }
  // Every tag token is cut out of the result, matched or not, so a stray
  // `</pasted_content>` never reaches a title. Literal prose that mentions the
  // tag loses only that token, which is acceptable.
  for (const t of tags) {
    emit(t.index)
    if (t.paired) depth += t.close ? -1 : 1
    last = t.end
  }
  emit(text.length)
  const lead = outside.join(' ')
  if (hasAtLeastCodePoints(lead, MIN_OUTSIDE_CHARS) && /[\p{L}\p{N}]/u.test(lead)) return lead
  return [...outside, ...inside].join(' ').trim()
}

// True when `s` has at least `n` code points; stops counting at `n`.
function hasAtLeastCodePoints(s, n) {
  let count = 0
  for (const _ of s) {
    if (++count >= n) return true
  }
  return false
}

/**
 * The text a person typed in `raw`, or null when nothing is left once injected
 * blocks are removed (or an unclosed injected block, or an injected heading
 * section, starts what remains). Pasted-content wrappers are unwrapped.
 */
export function typedTextOf(raw) {
  const text = removeInjectedBlocks(raw)
  const start = text.trimStart()
  if (!start || MACHINE_PROSE_PREFIXES.some((p) => start.startsWith(p))) return null
  const own = dropInjectedSection(text).trim()
  if (!own || MACHINE_PROSE_PREFIXES.some((p) => own.startsWith(p))) return null
  return unwrapPastedContent(own) || null
}

/**
 * The first-prompt preview of one `user` entry, or null when it is not a typed
 * prompt (#9363). The one rule behind the conversation list and search previews:
 * `isMeta`, `isCompactSummary` and `isSidechain` entries are skipped; a
 * tool_result array is skipped; otherwise the typed text, with injected wrapper
 * blocks removed (#9546), cut to 200 characters. A turn made only of injected
 * blocks yields null, so the caller falls through to the next user turn.
 *
 * @param {object} entry - a parsed JSONL entry
 * @returns {string|null}
 */
export function promptPreview(entry) {
  if (!entry || entry.type !== 'user') return null
  if (entry.isMeta === true || entry.isCompactSummary === true || entry.isSidechain === true) return null
  const content = entry.message?.content
  let raw = null
  if (typeof content === 'string') {
    raw = content
  } else if (Array.isArray(content)) {
    if (content.some((b) => b.type === 'tool_result')) return null
    raw = content
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
  }
  if (typeof raw !== 'string') return null
  const text = typedTextOf(raw)
  return text ? text.slice(0, 200) : null
}

/**
 * Parse raw JSONL text into Chroxy message format.
 * Shared parse core for the reader.
 *
 * Returns the parsed slice ALONGSIDE whether content was dropped to produce it
 * (#7484). Two independent things can drop content, and a caller cannot infer
 * either from the returned array: the `MAX_MESSAGES` message cap here, and the
 * `MAX_TRANSCRIPT_BYTES` tail read the caller may already have performed
 * (`byteTruncated`). Both mean "the client is not seeing the whole
 * conversation", which is exactly what `truncated` on the wire claims to say.
 *
 * @param {string} raw
 * @param {{ byteTruncated?: boolean }} [opts]
 * @returns {{ messages: Array<object>, truncated: boolean }}
 */
function parseJsonlContent(raw, { byteTruncated = false, strict = false } = {}) {
  const rawLines = raw.split('\n')
  const messages = []

  for (let i = 0; i < rawLines.length; i++) {
    // Blank and whitespace-only lines (including a CRLF `\r`) carry no record.
    const line = rawLines[i].trim()
    if (!line) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      // Strict (#7828): a record that does not parse in the MIDDLE of the file
      // is a DATA error, not an empty/shorter transcript. Two cuts are normal
      // and tolerated: the first line of a tail-only read (cut by construction)
      // and an unterminated final line (a crash, a kill mid-write, or a session
      // still being appended to) — everything before the cut still replays.
      //
      // Deliberate (#8956): the final-line tolerance does NOT require an earlier
      // parsed record. A file whose ONLY content is one unterminated unparseable
      // line reads as an empty SUCCESSFUL transcript. That is the right answer
      // for a session caught mid-write of its first record (crashed or still
      // active), and it is indistinguishable by shape from garbage; a terminated
      // garbage line is still refused. Pinned in transcript-provider-resolution.
      const tailCutFirstLine = byteTruncated && i === 0
      const unterminatedFinalLine = i === rawLines.length - 1
      if (strict && !tailCutFirstLine && !unterminatedFinalLine) {
        throw new TranscriptDataError('corrupt', `Transcript record ${i + 1} is not valid JSON (corrupt or truncated)`)
      }
      continue // skip malformed lines
    }

    // Skip non-message entries
    if (entry.type === 'queue-operation' || entry.type === 'file-history-snapshot') {
      continue
    }

    const timestamp = entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now()
    const messageId = entry.uuid || null

    if (entry.type === 'user') {
      // Extract text from user message content blocks
      const content = entry.message?.content
      let textParts
      if (typeof content === 'string') {
        // claude-tui writes the prompt as a plain string (#8951). The harness
        // writes string entries nobody typed too; those stay hidden.
        if (!isTypedPromptString(entry, content)) continue
        textParts = content
      } else if (Array.isArray(content)) {
        // Skip tool_result entries (they're part of tool flow, not user text)
        const hasToolResult = content.some(b => b.type === 'tool_result')
        if (hasToolResult) continue

        textParts = content
          .filter(b => b.type === 'text')
          .map(b => b.text)
          .join('\n')
      } else {
        continue
      }

      if (textParts) {
        messages.push({
          type: 'user_input',
          content: textParts,
          timestamp,
          messageId,
        })
      }
    } else if (entry.type === 'assistant') {
      const content = entry.message?.content
      if (!Array.isArray(content)) continue

      // Process each content block
      const textParts = []
      const toolUses = []

      for (const block of content) {
        if (block.type === 'text' && block.text) {
          textParts.push(block.text)
        } else if (block.type === 'tool_use') {
          toolUses.push(block)
        }
      }

      // Emit text response if any
      if (textParts.length > 0) {
        messages.push({
          type: 'response',
          content: textParts.join('\n'),
          timestamp,
          messageId,
        })
      }

      // Emit tool uses
      for (const tool of toolUses) {
        messages.push({
          type: 'tool_use',
          tool: tool.name || 'unknown',
          content: tool.input ? JSON.stringify(tool.input) : '',
          timestamp,
          messageId: tool.id || messageId,
        })
      }
    }
  }

  // Cap at MAX_MESSAGES most recent. The cap TRIPPING is the JSONL path's own
  // truncation signal — reported, never inferred: 500 returned messages is
  // equally the shape of a 500-message transcript that lost nothing.
  const capped = messages.length > MAX_MESSAGES
  return {
    messages: capped ? messages.slice(-MAX_MESSAGES) : messages,
    truncated: byteTruncated || capped,
  }
}

/**
 * This module's sole exported transcript reader (#7484/#7520; conversation-search/-scanner and transcript-tasks read transcripts their own way): returns { messages, truncated } so
 * a caller can report the slice's own truncation. The sync and array-returning
 * variants were removed in #7520 — the array shape structurally cannot report
 * truncation, which is the false-safety footgun this file used to carry.
 *
 * @param {string} filePath - Absolute path to the JSONL file
 * @param {number} [maxBytes]
 * @returns {Promise<{ messages: Array<object>, truncated: boolean }>}
 */
export async function readConversationHistoryWithMetaAsync(filePath, maxBytes = MAX_TRANSCRIPT_BYTES, opts = {}) {
  // Same reader, same admission, same descriptor checks as the strict endpoint;
  // the difference is only that an unreadable file or a corrupt record reads as
  // an empty history (the caller falls back to its in-memory buffer).
  try {
    return await readTranscriptCore(filePath, maxBytes, { ...opts, strict: false })
  } catch (err) {
    // A refusal for load is reported to the caller, not read as "no history".
    if (err instanceof ReadLimitError) throw err
    return { messages: [], truncated: false }
  }
}

/**
 * A transcript that cannot be served as data: absent, unreadable or corrupt.
 * Distinct from an empty transcript, which is a successful read (#7828).
 */
export class TranscriptDataError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TranscriptDataError'
    this.code = code // 'missing' | 'unreadable' | 'corrupt' | 'cancelled'
  }
}

/**
 * Strict sibling of readConversationHistoryWithMetaAsync for the read-only
 * transcript endpoint (#7828): same byte cap, same tail read, same message cap
 * and parser, but a missing/unreadable file or a corrupt record THROWS a
 * TranscriptDataError instead of reading as an empty successful transcript.
 *
 * The file is opened ONCE through the shared no-follow opener, and everything
 * after that (identity check, size, bytes) goes through that one descriptor, so
 * the object that was checked is the object that is read. When the caller
 * resolved and contained the path beforehand it passes that file's identity
 * (`expectedIdentity`, bigint dev + ino); an opened file with a different
 * identity is refused rather than read.
 *
 * @param {string} filePath
 * @param {number} [maxBytes]
 * @param {{ expectedIdentity?: { dev: bigint, ino: bigint } }} [opts]
 * @returns {Promise<{ messages: Array<object>, truncated: boolean }>}
 */
export async function readConversationTranscriptStrictAsync(filePath, maxBytes = MAX_TRANSCRIPT_BYTES, opts = {}) {
  return readTranscriptCore(filePath, maxBytes, { ...opts, strict: true })
}

/**
 * The one transcript read. EVERY transcript-reading entry point (the strict
 * endpoint, the full-history replay) goes through it, so none can skip the
 * pieces below:
 *   - admission: a daemon-wide cap on concurrent reads, a per-client cap, a
 *     bounded queue, identical in-flight reads shared, cancellation by signal
 *     (`opts.admitted` is for a caller that already holds a slot of the same
 *     limiter and must not queue behind itself);
 *   - a non-blocking open, with the regular-file check and the identity check
 *     made on the opened descriptor;
 *   - bounded, abortable reads.
 */
async function readTranscriptCore(filePath, maxBytes, { expectedIdentity, signal, strict, admitted = false, limiter = transcriptReadLimiter, clientKey = 'daemon', restricted = false } = {}) {
  const run = (sig) => readTranscriptBody(filePath, maxBytes, { expectedIdentity, signal: sig, strict })
  if (admitted) return run(signal)
  const key = `${filePath}\0${expectedIdentity ? `${expectedIdentity.dev}:${expectedIdentity.ino}` : ''}\0${maxBytes}\0${strict ? 's' : 'l'}`
  return limiter.submit({ key, clientKey: String(clientKey), signal, restricted }, run)
}

async function readTranscriptBody(filePath, maxBytes, { expectedIdentity, signal, strict }) {
  const cancelled = () => new TranscriptDataError('cancelled', 'Transcript read cancelled')
  if (signal?.aborted) throw cancelled()
  let raw
  let byteTruncated = false
  let fh
  try {
    fh = await openNoFollow(filePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0))
    const st = await fh.stat({ bigint: true })
    if (!st.isFile()) {
      throw new TranscriptDataError('unreadable', 'Transcript source is not a regular file')
    }
    if (expectedIdentity && (st.dev !== expectedIdentity.dev || st.ino !== expectedIdentity.ino)) {
      throw new TranscriptDataError('unreadable', 'Transcript file changed after it was resolved')
    }
    const size = Number(st.size)
    byteTruncated = size > maxBytes
    const start = byteTruncated ? size - maxBytes : 0
    const length = size - start
    const buf = Buffer.alloc(length)
    let off = 0
    while (off < length) {
      // Bounded steps, so a read nobody is waiting for any more stops promptly
      // instead of finishing a buffer-sized read first.
      if (signal?.aborted) throw cancelled()
      const { bytesRead } = await fh.read(buf, off, Math.min(length - off, READ_STEP_BYTES), start + off)
      if (bytesRead === 0) break
      off += bytesRead
    }
    raw = new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, off))
  } catch (err) {
    if (err instanceof TranscriptDataError) throw err
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new TranscriptDataError('missing', 'Transcript file not found')
    }
    throw new TranscriptDataError('unreadable', 'Transcript file could not be read; it may be in use or unreadable. Try again.')
  } finally {
    if (fh) await fh.close().catch(() => {})
  }
  return parseJsonlContent(raw, strict ? { byteTruncated, strict: true } : { byteTruncated })
}
