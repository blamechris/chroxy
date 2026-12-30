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
const ESC_MAX = 65536;
const PEM_DASH_ITER_MAX = 4096;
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
const PEM_MARKER = String.raw `----(?:END|BEGIN) `;
const PEM_PRIVATE_KEY_SOURCE = String.raw `-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?!['"\x60])[^-]*(?:-(?!${PEM_MARKER})[^-]*){0,${PEM_DASH_ITER_MAX}}(?:-(?!${PEM_MARKER})[\s\S]*)?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----)?`;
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
const quotedForm = (open, plain, esc, close) => String.raw `${open}(?:${plain}|${esc})${plain}*(?:(?:${esc}${plain}*){0,${ESC_MAX}}(?:${close}|\\?$)|(?:${esc}${plain}*){${ESC_MAX}}\\[^\r\n]*)`;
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
    new RegExp(String.raw `(?:token|password|secret|apiKey|api_key|authorization|credential|private_key|aws_secret_access_key|x-api-key)(?:\\?["'])?\s*[:=]\s*(?:` +
        quotedForm('"', String.raw `[^"\\\r\n]`, String.raw `\\.`, '"') +
        '|' + quotedForm(String.raw `\$'`, String.raw `[^'\\\r\n]`, String.raw `\\.`, "'") +
        '|' + quotedForm("'", String.raw `[^'\\\r\n]`, String.raw `\\.`, "'") +
        '|' + quotedForm(String.raw `\\"`, String.raw `[^\\\r\n]`, String.raw `\\(?!")`, String.raw `\\"`) +
        String.raw `|(?:\\?["'])?` + PEM_PRIVATE_KEY_SOURCE +
        String.raw `|(?:\\?["'])?[A-Za-z0-9_\-./+=]{8,}(?:\\?["'])?)`, 'gi'),
];
// JWT shape: `eyJ` + base64url, a dot, base64url, a dot, base64url, each segment at
// least 8 characters after `eyJ` in the header, and no leading boundary (#9813).
// The marker and length floors distinguish it from ordinary dotted identifiers, including
// when it follows an identifier character. This is matched by a scan rather than by one regex
// (`eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`),
// so that the time taken is linear in the length of the text: the segments are maximal
// runs (the class holds no `.`), a candidate's outcome depends only on the runs that
// follow it, and the scan reads each run a bounded number of times, skipping the other
// candidates that share a failed candidate's first run. It reports exactly the spans
// the regex does (tests/redaction-bounded-time.test.js compares the two).
const JWT_SEGMENT_MIN = 8;
function isWordChar(c) {
    return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}
// The end of the base64url run starting at `i` ([A-Za-z0-9_-]).
function tokenRunEnd(s, i) {
    while (i < s.length) {
        const c = s.charCodeAt(i);
        if (!isWordChar(c) && c !== 45)
            break;
        i++;
    }
    return i;
}
/**
 * First JWT span at or after `from`, as `[start, end]` (end exclusive), or null.
 * @param {string} s
 * @param {number} from
 * @returns {[number, number]|null}
 */
function findJwtSpan(s, from, requireBoundary = false) {
    let p = s.indexOf('eyJ', from);
    while (p !== -1) {
        if (requireBoundary && p > 0 && isWordChar(s.charCodeAt(p - 1))) {
            p = s.indexOf('eyJ', p + 1);
            continue;
        }
        const e1 = tokenRunEnd(s, p + 3);
        if (e1 - (p + 3) >= JWT_SEGMENT_MIN && s.charCodeAt(e1) === 46) {
            const e2 = tokenRunEnd(s, e1 + 1);
            if (e2 - (e1 + 1) >= JWT_SEGMENT_MIN && s.charCodeAt(e2) === 46) {
                const e3 = tokenRunEnd(s, e2 + 1);
                if (e3 - (e2 + 1) >= JWT_SEGMENT_MIN)
                    return [p, e3];
            }
        }
        // Every later `eyJ` inside this first run sees the same runs after it.
        p = s.indexOf('eyJ', Math.max(p + 1, e1));
    }
    return null;
}
/**
 * The JWT matcher, shaped like a global RegExp for the two ways the patterns are
 * used: `string.replace(pattern, '[REDACTED]')` (the replacement is literal text)
 * and the `lastIndex` / `exec` loop in the logger's escape-aware pass.
 */
const JWT_PATTERN = makeJwtPattern();
function makeJwtPattern(requireBoundary = false) {
    return {
        global: true,
        lastIndex: 0,
        exec(s) {
            s = String(s);
            const span = findJwtSpan(s, this.lastIndex, requireBoundary);
            if (!span) {
                this.lastIndex = 0;
                return null;
            }
            this.lastIndex = span[1];
            const match = [s.slice(span[0], span[1])];
            match.index = span[0];
            match.input = s;
            return match;
        },
        test(s) {
            return findJwtSpan(String(s), 0, requireBoundary) !== null;
        },
        [Symbol.replace](s, replacement) {
            s = String(s);
            let out = '';
            let last = 0;
            for (let span = findJwtSpan(s, 0, requireBoundary); span; span = findJwtSpan(s, last, requireBoundary)) {
                out += s.slice(last, span[0]) + replacement;
                last = span[1];
            }
            return last === 0 ? s : out + s.slice(last);
        },
    };
}
// Provider API key patterns (#2961). These run separately so we can emit a
// bare "[REDACTED]" regardless of any surrounding key/value syntax — the raw
// key often appears mid-sentence in stderr (e.g., "invalid api key sk-...").
// Length floors are tuned to avoid false positives on short identifiers like
// product SKUs or the literal word "AIzawa".
const API_KEY_PATTERNS = [
    // Anthropic: sk-ant-api03-... Real keys are well over 40 trailing chars.
    /sk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{40,}/g,
    // OpenAI project-scoped keys: sk-proj-... (typically 40+ chars after prefix)
    /sk-proj-[A-Za-z0-9_-]{40,}/g,
    // OpenAI legacy secret keys: sk- followed by 40+ chars. Must not match
    // sk-ant- / sk-proj- — negative lookahead keeps
    // them from being partially redacted.
    /sk-(?!ant-|proj-)[A-Za-z0-9]{40,}/g,
    // Recognised credential prefixes carry no leading \b (#8416): a token right after a
    // word character or a literal `\n` is still a credential; the length floors keep short identifiers
    // readable. A word ending in `sk-` (`task-`, `disk-`, `risk-`) followed by 40+ alphanumerics IS masked,
    // on purpose: conservative, and edited-input refuses an edit of such text (fail-closed).
    // Google API keys: AIza + exactly 35 chars of [A-Za-z0-9_-].
    // No trailing check: also mask the fixed-length shape inside a longer identifier (#9130).
    /AIza[A-Za-z0-9_-]{35}/g,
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
    // #8416, #9812: classic GitHub personal access tokens: ghp_ + at least 36 alphanumeric
    // characters. Mask the whole run if the length grows; there is no boundary on either end.
    /ghp_[A-Za-z0-9]{36,}/g,
    // #9396: a PEM private-key block with no key name in front of it (see PEM_PRIVATE_KEY_SOURCE).
    new RegExp(PEM_PRIVATE_KEY_SOURCE, 'g'),
    // OpenRouter: sk-or-v1-<64 hex> (#9579). The generic sk- rule above needs an
    // alphanumeric right after `sk-`, so it never matched these.
    /sk-or-(?:v\d+-)?[A-Za-z0-9_-]{32,}/g,
];
// Pre-#9812 sequential API rules, including the bounded entries and late fallback entries.
// Their order and exact grammar matter: consuming an interior PEM marker can extend a later
// PEM match. Keep this replay independent of the broadened original-text matchers.
const LEGACY_API_KEY_PATTERNS = [
    /sk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{40,}/g,
    /sk-proj-[A-Za-z0-9_-]{40,}/g,
    /sk-(?!ant-|proj-)[A-Za-z0-9]{40,}/g,
    /AIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_])/g,
    makeJwtPattern(true),
    /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]{20,}/g,
    /ghp_[A-Za-z0-9]{36}\b/g,
    new RegExp(PEM_PRIVATE_KEY_SOURCE, 'g'),
    /sk-or-(?:v\d+-)?[A-Za-z0-9_-]{32,}/g,
    /AIza[A-Za-z0-9_-]{35}/g,
    /ghp_[A-Za-z0-9]{36}/g,
];
/**
 * Walk matches on the original text, including credential overlaps (#9812).
 * A global regex alone skips a next prefix partly consumed by its previous match (`sk-…sk-…`).
 * For the regex API shapes, recheck the final 38 characters: the Google shape is fixed at 39,
 * and every variable-length shape's prefix crossing its body delimiter is shorter than that.
 * Starts earlier in a variable-length body either end at the same place (already covered) or,
 * for PEM, begin beyond the marker that ended the body. Only a constant-size tail is reread.
 * JWTs can overlap from anywhere in the payload or signature run, so restart at the payload;
 * candidates in the header cannot extend the match. Each run is still scanned a bounded
 * number of times. Key-name and URL-password matches retain their existing global walk.
 * @param {RegExp|typeof JWT_PATTERN} pattern
 * @param {string} text
 */
export function* redactionMatches(pattern, text) {
    pattern.lastIndex = 0;
    const api = API_KEY_PATTERNS.includes(pattern);
    try {
        let match;
        while ((match = pattern.exec(text)) !== null) {
            yield match;
            if (api) {
                const restart = pattern === JWT_PATTERN
                    ? match.index + match[0].indexOf('.') + 1
                    : match.index + match[0].length - 38;
                pattern.lastIndex = Math.max(match.index + 1, restart);
            }
            else if (match[0].length === 0)
                pattern.lastIndex++;
        }
    }
    finally {
        pattern.lastIndex = 0;
    }
}
/**
 * Key NAMES whose VALUE is always a secret (the broadcast sanitizer redacts
 * these wholesale regardless of value shape). Kept here so the broadcast path
 * and any other consumer share one list.
 */
const SENSITIVE_KEY_NAMES = new Set([
    'token', 'password', 'apikey', 'secret', 'authorization',
    'credential', 'private_key', 'api_key',
    'anthropic_api_key', 'aws_secret_access_key', 'access_token', 'x-api-key',
]);
let redactionFallbackWarned = false;
/**
 * Say once per process that a redaction fell back to a full mask: a silent fallback would hide a
 * pattern that now throws on real input. Only the error's NAME goes out, never its message or any
 * part of the input, and the logger is not called (the logger redacts through here, so a log call
 * could recurse); the warning goes to the process.
 *
 * @param {unknown} err
 */
export function noteRedactionFallback(err) {
    if (redactionFallbackWarned)
        return;
    redactionFallbackWarned = true;
    try {
        const name = err && typeof err === 'object' && typeof err.name === 'string' ? err.name : undefined;
        process.emitWarning('redaction fell back to a full mask', { code: 'CHROXY_REDACT_FALLBACK', detail: name });
    }
    catch {
        // A warning must never turn the fallback into a throw.
    }
}
/** TEST ONLY: allow the next fallback to warn again. */
export function resetRedactionFallbackWarningForTest() {
    redactionFallbackWarned = false;
}
/**
 * Redact secret-shaped substrings from a string value. This is the logger's
 * existing redaction behavior, hoisted so the tool-broadcast path reuses the
 * exact same patterns and replacement rules.
 *
 * - `SENSITIVE_PATTERNS` keep the key name or URL prefix and redact only the secret.
 * - `API_KEY_PATTERNS` redact the whole match (bare `[REDACTED]`).
 *
 * @param {string} msg
 * @returns {string}
 */
export function redactValue(msg) {
    // Fail closed: if applying a pattern throws (the regex engine's stack is finite, and a future
    // pattern could meet an input that exhausts it), an exception out of here would reach callers that
    // are not guarded (the broadcast sanitizer, the logger's write), so the text is masked whole
    // instead. The iteration bounds above are what keep this from ever happening, and the fallback
    // says so once (see noteRedactionFallback).
    // Not a string: there is nothing to scan, and the one warning is kept for a real engine failure.
    if (typeof msg !== 'string')
        return '[REDACTED]';
    try {
        return applyRedaction(msg);
    }
    catch (err) {
        noteRedactionFallback(err);
        return '[REDACTED]';
    }
}
function spanForMatch(pattern, match) {
    let start = match.index;
    const end = start + match[0].length;
    let space = false;
    if (SENSITIVE_PATTERNS.includes(pattern)) {
        if (match.groups?.urlPassword !== undefined)
            start = match.indices.groups.urlPassword[0];
        else {
            // Preserve the existing key-name and Bearer formatting.
            const sep = match[0].search(/[:=]/);
            if (sep >= 0) {
                start += sep + 1;
                space = true;
            }
            else if (match[0].startsWith('Bearer'))
                start += 'Bearer '.length;
        }
    }
    return { start, end, space };
}
function applyRedaction(msg) {
    const lists = [];
    for (const pattern of [...SENSITIVE_PATTERNS, ...API_KEY_PATTERNS]) {
        const spans = [];
        for (const match of redactionMatches(pattern, msg)) {
            spans.push(spanForMatch(pattern, match));
        }
        if (spans.length)
            lists.push({ spans, index: 0 });
    }
    // Replay ALL legacy passes, including API replacements before PEM, and project their
    // coverage onto the original text. A replacement can consume an interior BEGIN/END marker
    // and make a later PEM match extend to the next marker or EOF. Broader patterns alone cannot
    // preserve that composition. The fixed number of passes and monotone offset maps keep this
    // linear; markers map to the replaced source interval, so later matches cannot lose coverage.
    let text = msg;
    let offsets;
    const legacyPatterns = [...SENSITIVE_PATTERNS, ...LEGACY_API_KEY_PATTERNS];
    for (const pattern of legacyPatterns) {
        const edits = [];
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(text)) !== null)
            edits.push(spanForMatch(pattern, match));
        pattern.lastIndex = 0;
        if (!edits.length)
            continue;
        const projected = edits.map(({ start, end, space }) => ({ start: offsets ? offsets[start] : start, end: offsets ? offsets[end] : end, space }));
        lists.push({ spans: projected, index: 0 });
        if (pattern === legacyPatterns.at(-1))
            break;
        const chunks = [];
        let length = text.length;
        for (const edit of edits)
            length += '[REDACTED]'.length + Number(edit.space) - (edit.end - edit.start);
        const nextOffsets = new Uint32Array(length + 1);
        let from = 0;
        let to = 0;
        const copy = (end) => {
            if (offsets)
                nextOffsets.set(offsets.subarray(from, end + 1), to);
            else
                for (let i = from; i <= end; i++)
                    nextOffsets[to + i - from] = i;
            to += end - from;
        };
        for (let i = 0; i < edits.length; i++) {
            const edit = edits[i];
            copy(edit.start);
            const marker = edit.space ? ' [REDACTED]' : '[REDACTED]';
            chunks.push(text.slice(from, edit.start), marker);
            nextOffsets.fill(projected[i].start, to, to + marker.length);
            to += marker.length;
            nextOffsets[to] = projected[i].end;
            from = edit.end;
        }
        copy(text.length);
        chunks.push(text.slice(from));
        text = chunks.join('');
        offsets = nextOffsets;
    }
    // Each list is ordered already. Merge the fixed number of lists in linear time, without
    // sorting all matches, then emit each union once. Pattern order never changes what is masked.
    const out = [];
    let pending;
    let last = 0;
    const emit = () => {
        out.push(msg.slice(last, pending.start), pending.space ? ' [REDACTED]' : '[REDACTED]');
        last = pending.end;
    };
    while (true) {
        let first;
        for (const list of lists) {
            const next = list.spans[list.index];
            if (next && (!first || next.start < first.spans[first.index].start))
                first = list;
        }
        if (!first)
            break;
        const span = first.spans[first.index++];
        if (pending && span.start <= pending.end)
            pending.end = Math.max(pending.end, span.end);
        else {
            if (pending)
                emit();
            pending = span;
        }
    }
    if (!pending)
        return msg;
    emit();
    out.push(msg.slice(last));
    return out.join('');
}
// -- Broadcast safety (#6029) --
// Relocated here (#6038) from ws-permissions.js so both broadcast paths — the
// hook path (ws-permissions.js) AND the SDK/TUI provider path
// (permission-manager.js) — share one sanitizer. This is a leaf module, so
// permission-manager.js can import it without pulling in the HTTP-handler stack
// or risking an import cycle.
const MAX_INPUT_CHARS = 10_240; // ~10K chars max for broadcast (JS string length, not bytes)
// Cap recursion so a pathologically deep or cyclic tool_input can't blow the
// stack. Real tool inputs are shallow; anything past this is summarized away.
const MAX_SANITIZE_DEPTH = 8;
/**
 * Recursively redact a single tool_input value of any shape (#6029). Applies the
 * KEY-NAME pass to object keys and the VALUE-SHAPE pass (`redactValue`) to every
 * string at any depth, so a secret nested inside an object or array — e.g.
 * `{ env: { TOKEN: 'sk-ant-…' } }`, `{ args: ['--token', 'sk-ant-…'] }`, or
 * `{ headers: { Authorization: 'Bearer …' } }` — can't slip past the top-level
 * scan. `seen` guards against cycles; `depth` caps pathological nesting.
 *
 * @param {*} value
 * @param {number} depth
 * @param {WeakSet} seen
 * @returns {*}
 */
function redactDeep(value, depth, seen, maxChars = MAX_INPUT_CHARS) {
    if (typeof value === 'string') {
        // Redact the whole string, then cut the redacted result (`clipRedacted`).
        const { text: redacted, clipped } = redactWhole(value);
        return clipped || redacted.length > maxChars
            // The cap is taken from the text before the unsafe tail, so a value longer than
            // the cap by more than the margin keeps exactly maxChars (and a whole input
            // that is still over the cap is summarized, as it always was).
            ? clipRedacted(redacted, maxChars + REDACT_SCAN_MARGIN, '... [truncated]')
            : redacted;
    }
    if (!value || typeof value !== 'object')
        return value;
    if (depth >= MAX_SANITIZE_DEPTH)
        return '[REDACTED:depth]';
    if (seen.has(value))
        return '[REDACTED:cycle]';
    seen.add(value);
    let out;
    if (Array.isArray(value)) {
        out = value.map((item) => redactDeep(item, depth + 1, seen, maxChars));
    }
    else {
        out = {};
        for (const [key, child] of Object.entries(value)) {
            out[key] = SENSITIVE_KEY_NAMES.has(key.toLowerCase())
                ? '[REDACTED]'
                : redactDeep(child, depth + 1, seen, maxChars);
        }
    }
    seen.delete(value);
    return out;
}
/**
 * Sanitize tool input for broadcast: redact sensitive fields and truncate large
 * values. Two passes (#6029): a KEY-NAME pass redacts values under sensitive
 * keys wholesale, and a VALUE-SHAPE pass runs every string value (at ANY depth)
 * through `redactValue` so a secret embedded under a benign key — e.g.
 * `{ command: 'export TOKEN=sk-ant-…' }`, `{ url: 'https://discord.com/api/webhooks/…' }`,
 * or nested in `{ env: { TOKEN: 'sk-ant-…' } }` / `{ args: ['--token', 'sk-ant-…'] }`
 * — is redacted before it reaches any client. Both passes recurse through nested
 * objects and arrays.
 *
 * The `maxChars` cap governs BOTH the per-string truncation and the whole-object
 * summary fallback. It defaults to `MAX_INPUT_CHARS` (the ~10K broadcast cap), so
 * every existing broadcast caller is byte-for-byte unchanged. The pull path
 * (#6543 `get_permission_input`, which needs the FULL content to build a
 * pre-write diff) passes a larger `maxChars` (`PULL_MAX_INPUT_CHARS`) — for an
 * object input (which every real tool_input is), the secret-stripping passes
 * (KEY-NAME + VALUE-SHAPE) run on every value regardless of the cap, so a higher
 * cap never weakens redaction, only the truncation threshold. Bare strings also
 * use the bounded per-string path (#8416): they are redacted before truncation,
 * subject to the same admission ceiling and unsafe-tail rule as string properties.
 * This intentionally changes oversized root strings from pass-through to bounded
 * output. Other non-object inputs are returned as-is.
 *
 * @param {*} input
 * @param {{ maxChars?: number }} [opts]
 * @returns {*}
 */
function sanitizeToolInput(input, { maxChars = MAX_INPUT_CHARS } = {}) {
    if (typeof input === 'string')
        return redactDeep(input, 0, new WeakSet(), maxChars);
    if (!input || typeof input !== 'object')
        return input;
    const seen = new WeakSet();
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        result[key] = SENSITIVE_KEY_NAMES.has(key.toLowerCase())
            ? '[REDACTED]'
            : redactDeep(value, 1, seen, maxChars);
    }
    // Final size check on the whole object
    const serialized = JSON.stringify(result);
    if (serialized.length > maxChars) {
        // The string VALUES in `result` are already redacted, before serialization, so the clip cannot
        // expose a credential held in a value. Property NAMES are not value-scanned (pre-existing). The serialization is deliberately NOT re-scanned as text: a key like
        // `not_a_token` would then lose a value the broadcast kept (permission-outcome-history P3).
        return markSanitized({ _truncated: true, summary: serialized.slice(0, maxChars) + '... [truncated]' });
    }
    return markSanitized(result);
}
/**
 * #8503: the objects `sanitizeToolInput` itself returned, by identity. A consumer
 * that keeps a tool input (the permission journal) can then tell the value that was
 * ALREADY broadcast, which it must keep exactly, from a raw one, which it must
 * sanitize first. The answer cannot come from the value's content: a `_truncated`
 * key, a `summary`, any shape at all is something an agent can write into its own
 * tool input, so a content test would let agent-authored data pass for the
 * sanitizer's output (or have the sanitizer's own output re-shaped as if it were
 * the agent's). A WeakSet holds no content, is not serialized, and is not reachable
 * from a tool input.
 */
const SANITIZED_INPUTS = new WeakSet();
function markSanitized(value) {
    SANITIZED_INPUTS.add(value);
    return value;
}
/** @param {unknown} value @returns {boolean} true only for an object `sanitizeToolInput` returned (this process, not a copy of it) */
function isSanitizedToolInput(value) {
    return !!value && typeof value === 'object' && SANITIZED_INPUTS.has(value);
}
/**
 * #6543: the truncation cap for the `get_permission_input` PULL path — the
 * client needs the un-broadcast-truncated (but still secret-redacted) tool input
 * to build a full pre-write diff. Generous enough for any realistic file edit,
 * bounded so a pathological input can't blast the wire (the diff falls back to a
 * whole-file view past `computeHunks`'s own line guard anyway).
 */
const PULL_MAX_INPUT_CHARS = 512 * 1024; // 512K chars
/**
 * How many characters of redacted text the callers that keep a field for display
 * or for a record keep: an OUTPUT budget, applied after the whole text is redacted.
 */
export const REDACT_KEEP_MAX = 8192;
/**
 * The most text the pattern redactor is ever handed in one call, in characters. It
 * is an admission ceiling for pathological sizes, far above any text a caller shows
 * or keeps: matching is linear, so text up to the ceiling is redacted WHOLE and the
 * caller cuts the redacted result afterwards, which cannot expose a secret.
 */
export const REDACT_ADMISSION_MAX = 4 * 1024 * 1024;
/**
 * The part of `text` the patterns are handed when no more than `scanMax` characters
 * may be scanned. Text within the bound is returned whole. Longer text is cut at the
 * last whitespace inside the bound, and a run with no whitespace to stop at is
 * discarded, never half-kept, so the cut does not leave the front of a token that the
 * patterns can no longer recognise. This is the only lossy step in redaction, and it
 * applies only past the admission ceiling.
 *
 * @param {string} text
 * @param {number} scanMax
 * @returns {{ text: string, clipped: boolean }}
 */
export function scanWindow(text, scanMax) {
    if (text.length <= scanMax)
        return { text, clipped: false };
    const head = text.slice(0, scanMax);
    const cut = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\n'), head.lastIndexOf('\t'), head.lastIndexOf('\r'));
    return { text: cut > 0 ? head.slice(0, cut) : '', clipped: true };
}
/**
 * How much of the end of a clipped, redacted result is not kept. A pattern fragment
 * that straddled a cut (the front of a key, the BEGIN line of a PEM block, a token
 * run shorter than the 8 characters that make it a match) is at most this far from
 * the end of the kept text, and replacements before the fragment only shorten the
 * text ahead of it. The margin does NOT depend on the length of a value (#9396): a
 * quoted value or a PEM body that reaches the cut has no closing quote or END line
 * in the kept text, and the patterns redact such a value to the end of the input,
 * however long it is, so no part of its body is a fragment to drop.
 */
export const REDACT_SCAN_MARGIN = 2048;
/** `text` without the last {@link REDACT_SCAN_MARGIN} characters. */
export function withoutUnsafeTail(text) {
    return text.slice(0, Math.max(0, text.length - REDACT_SCAN_MARGIN));
}
/**
 * The one rule for every cut of redacted text. Keep at most `max` characters of
 * `redacted`, drop the last {@link REDACT_SCAN_MARGIN} of those, and append `marker`.
 * Callers use it whenever the result is clipped, whether by length or because the
 * tail of the raw text was discarded at the ceiling; unclipped text is returned as it
 * is, without calling this.
 *
 * @param {string} redacted
 * @param {number} max
 * @param {string} [marker]
 * @returns {string}
 */
export function clipRedacted(redacted, max, marker = '') {
    return withoutUnsafeTail(redacted.slice(0, Math.max(0, max))) + marker;
}
/**
 * Redact the whole of `text`, up to the admission ceiling. `clipped` says the text
 * was longer than the ceiling and its tail was discarded (see {@link scanWindow});
 * the redacted text can then end in a fragment of a match that the discarded tail
 * would have completed, and the caller cuts it with {@link clipRedacted}.
 *
 * @param {unknown} text
 * @param {number} [ceiling]
 * @returns {{ text: string, clipped: boolean }}
 */
export function redactWhole(text, ceiling = REDACT_ADMISSION_MAX) {
    const s = typeof text === 'string' ? text : String(text ?? '');
    const window = scanWindow(s, ceiling);
    return { text: redactValue(window.text), clipped: window.clipped };
}
/**
 * Redact the whole of `text` (up to the admission ceiling) and return it, for
 * callers that cut the result themselves. Only text past the ceiling loses its tail
 * first, and then the end of what remains is dropped as well
 * ({@link withoutUnsafeTail}): a fragment of a match the discarded text would have
 * completed is not kept. `max`, when given, is an OUTPUT budget: the redacted result
 * is sliced to it, which keeps the readable prefix and cannot expose a matched secret.
 *
 * @param {unknown} text
 * @param {number} [max]
 * @returns {string}
 */
export function redactBounded(text, max) {
    const { text: redacted, clipped } = redactWhole(text);
    const kept = clipped ? withoutUnsafeTail(redacted) : redacted;
    return max === undefined ? kept : kept.slice(0, max);
}
/**
 * How much of a permission prompt's identifying field the permission transcript
 * keeps. Applied where the field is produced (so the copy held with a pending
 * prompt is bounded too), and again by the history layer as it records.
 */
export const RECORD_DESCRIPTION_MAX = 500;
/** How much of a serialized input a description shows when no field names the call. */
const SERIALIZED_DESCRIPTION_MAX = 200;
/**
 * The identifying field of a tool input that a permission prompt is described
 * by: the one precedence every producer shares.
 *
 * @param {unknown} rawInput
 * @returns {unknown} the field's value, or undefined when the input has none
 */
function namedField(rawInput) {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput))
        return undefined;
    return rawInput.description || rawInput.command || rawInput.file_path || rawInput.pattern || rawInput.query || undefined;
}
/**
 * The identifying field of a RAW tool input that a permission prompt is
 * described by, redacted and clipped to `RECORD_DESCRIPTION_MAX`; `undefined`
 * when the input has none. Read from the raw input on purpose: the broadcast
 * copy of a large input is replaced by a truncation wrapper that no longer has
 * the field. Redacted before it is clipped, never after.
 *
 * @param {unknown} rawInput
 * @returns {string|undefined}
 */
export function describeByNamedField(rawInput) {
    const named = namedField(rawInput);
    return named ? redactBounded(String(named)).slice(0, RECORD_DESCRIPTION_MAX) : undefined;
}
// Bounds on the walk `describeToolInput` makes. Only 200 characters of its
// result are ever shown, so it needs only the first few entries of an input.
const DESCRIBE_MAX_ENTRIES = 64;
const OMITTED_TEXT = '[omitted]';
/**
 * A redacted, bounded copy of a tool input for DESCRIBING it (never for
 * broadcast: `sanitizeToolInput` owns that). Every property name and every
 * string value is redacted as the RAW string, before it is JSON-escaped (an
 * escaped `\n` hides a credential from patterns that expect a word boundary) and
 * before it is shortened (a clip can leave a prefix no pattern recognises). A
 * string is redacted whole by `redactBounded` before it is shortened.
 *
 * @param {*} value
 * @param {number} depth
 * @param {WeakSet} seen
 * @param {{ left: number }} budget entries still to be read, shared across the walk
 * @returns {*}
 */
function redactedForDescription(value, depth, seen, budget) {
    if (typeof value === 'string') {
        const text = redactBounded(value);
        return value && !text ? OMITTED_TEXT : text.slice(0, SERIALIZED_DESCRIPTION_MAX);
    }
    if (value === null || typeof value === 'number' || typeof value === 'boolean')
        return value;
    if (typeof value !== 'object')
        return String(value);
    if (depth >= MAX_SANITIZE_DEPTH)
        return '[REDACTED:depth]';
    if (seen.has(value))
        return '[REDACTED:cycle]';
    seen.add(value);
    let out;
    if (Array.isArray(value)) {
        out = [];
        for (const item of value) {
            if (budget.left <= 0)
                break;
            budget.left -= 1;
            out.push(redactedForDescription(item, depth + 1, seen, budget));
        }
    }
    else {
        out = Object.create(null);
        for (const [key, child] of Object.entries(value)) {
            if (budget.left <= 0)
                break;
            budget.left -= 1;
            const name = redactedForDescription(key, depth + 1, seen, budget);
            out[name] = SENSITIVE_KEY_NAMES.has(key.toLowerCase())
                ? '[REDACTED]'
                : redactedForDescription(child, depth + 1, seen, budget);
        }
    }
    seen.delete(value);
    return out;
}
/**
 * The human-readable `description` of a permission prompt, derived from its
 * tool input. The ONE place a producer (in-process sdk/byok/codex, hook-routed
 * claude-tui/claude-cli) builds it, so what a description may carry is decided
 * once.
 *
 * - An input with an identifying field (command, file_path, ...) is described by
 *   that field, redacted whole, then clipped.
 * - Anything else is described by a structurally redacted copy of the input
 *   (`redactedForDescription`), serialized: a value under a sensitive key reads
 *   `[REDACTED]` exactly as it does in the prompt's `input`, and secrets in
 *   property names are redacted too. The raw input is never serialized, and the
 *   sanitizer's size-clipped summary is never used: this walk reads the input
 *   itself, redacting each string whole before it is shortened.
 *
 * The serialization is scanned once more (defence in depth), then clipped to the
 * length a client shows.
 *
 * @param {unknown} rawInput
 * @param {string} [emptyFallback] returned when the input has nothing to describe
 * @returns {string}
 */
export function describeToolInput(rawInput, emptyFallback = '') {
    const named = namedField(rawInput);
    if (named) {
        const text = redactBounded(String(named), REDACT_KEEP_MAX);
        if (text)
            return text;
    }
    if (rawInput && typeof rawInput === 'object' && Object.keys(rawInput).length > 0) {
        const walked = redactedForDescription(rawInput, 0, new WeakSet(), { left: DESCRIBE_MAX_ENTRIES });
        return redactValue(JSON.stringify(walked)).slice(0, SERIALIZED_DESCRIPTION_MAX);
    }
    return emptyFallback;
}
/**
 * A prompt description composed by a producer from its own fields (not derived
 * from a tool input): redacted whole, then clipped to the length
 * a client shows. The MCP trust prompt uses it, so every description follows one
 * policy.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function describeComposedText(text) {
    return redactBounded(text).slice(0, SERIALIZED_DESCRIPTION_MAX);
}
export { SENSITIVE_PATTERNS, API_KEY_PATTERNS, JWT_PATTERN, SENSITIVE_KEY_NAMES, sanitizeToolInput, isSanitizedToolInput, PULL_MAX_INPUT_CHARS, MAX_INPUT_CHARS };
