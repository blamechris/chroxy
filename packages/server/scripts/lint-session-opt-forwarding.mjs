#!/usr/bin/env node
/**
 * Lint: every class that extends `BaseSession` (or
 * `JsonlSubprocessSession`, the middle layer above the subprocess
 * providers) MUST forward every constructor opt accepted by
 * `BaseSession` down to `super()`. Otherwise the opt is silently dropped
 * on its way down — the middle-layer trap documented in project memory as
 * `feedback_jsonl_subprocess_middle_layer.md` and repeated three times
 * historically (#3224, #3231, #4790).
 *
 * #5367 inverted the policing model. Subclasses no longer hand-maintain a
 * parallel destructure + `super({ ... })`; they call the canonical picker
 * `super(buildBaseSessionOpts(opts, { ...overrides }))`. The lint now:
 *
 * 1. Parses the canonical opt set from the `BaseSession` constructor
 *    destructure (parseBaseSessionOpts).
 * 2. Parses the exported `BASE_SESSION_OPT_KEYS` array literal
 *    (parseBaseSessionOptKeysArray) and ASSERTS it equals (1). This array
 *    is what `buildBaseSessionOpts()` iterates at runtime, so a drift
 *    between it and the real ctor would silently drop the mismatched key —
 *    this is the NEW primary drift guard (exit 2).
 * 3. Walks every `*.js` under `packages/server/src/` and, for each
 *    `class X extends <session base>` — a declaration OR a class expression
 *    (`const X = class extends <session base>`, #9558) — inspects the `super(...)` shape:
 *      - `super(buildBaseSessionOpts(...))` → COMPLIANT by construction
 *        (coverage guaranteed by step 2 + the picker copying every key).
 *      - `super(opts)` / `super({ ...opts })` → naturally immune.
 *      - `super({ explicit, keys })` object literal → analyzed per-key
 *        against the canonical set (catches a hand-rolled drop, including
 *        a single-arg ctor that writes `super({ cwd })` and loses the rest).
 *      - anything else (e.g. `super(someOtherFn(opts))`) → OFFENSE, since
 *        it could silently drop keys.
 *
 * Opt-out:
 *   - A `// lint-ignore-opt-forwarding: <key1>,<key2>` comment placed
 *     immediately above the class declaration whitelists specific opts
 *     for that class (object-literal path only). Use sparingly — the
 *     comment should explain why.
 *
 * Issue: #4797 (original), #5367 (picker + inversion). Trap that motivated
 * this lint: #4790 (fixed in #4795).
 *
 * Exit codes:
 *   0 — every subclass forwards every BaseSession opt (or is whitelisted)
 *   1 — at least one subclass offender found (printed with file:line)
 *   2 — BASE_SESSION_OPT_KEYS drifted from the ctor, or a parser failure
 *
 * Flags:
 *   --src-dir <path>   Override the src directory (used by tests against
 *                      fixture trees). Defaults to `../src` relative to
 *                      this script.
 *   --dry-run          Print offenders without failing the exit code.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Dynamic, so an unloadable stripper exits 2 ("the lint could not run") rather
// than 1 ("a subclass drops an opt").
let stripComments
let classRoster
try {
  ({ stripComments, classRoster } = await import('./lib/strip-comments.mjs'))
} catch (err) {
  console.error(`lint-session-opt-forwarding: cannot load the comment stripper: ${err.message}`)
  process.exit(2)
}

// A stripper throw is "the lint could not read this file", not "a subclass drops
// an opt" — it must not escape as an uncaught exception, which exits 1 and this
// lint reserves 1 for the latter. Four call sites, so the guard is the wrapper
// rather than four try/catch blocks (#7248 review).
function strip(src, fileName) {
  try {
    return stripComments(src, fileName)
  } catch (err) {
    console.error(`lint-session-opt-forwarding: cannot strip comments from ${fileName}: ${err.message}`)
    process.exit(2)
  }
}

// Same contract as strip(): a parser throw is "could not read this file" (exit 2),
// never an uncaught exception (exit 1 is reserved for "a subclass drops an opt").
function rosterOf(src, fileName) {
  try {
    const { classes, diagnostics } = classRoster(src, fileName)
    // A file that does not parse yields a tree that silently omits whatever the
    // error swallowed (an unterminated template or unclosed JSX tag hides every
    // class below it), so neither the matcher nor the floor could see it. That is
    // "could not read", not "no classes".
    if (diagnostics.length) {
      console.error(`lint-session-opt-forwarding: cannot read ${fileName}: it does not parse `
        + `(line ${diagnostics[0].line}: ${diagnostics[0].message}), so a session subclass below it could be hidden`)
      process.exit(2)
    }
    return classes
  } catch (err) {
    console.error(`lint-session-opt-forwarding: cannot parse classes in ${fileName}: ${err.message}`)
    process.exit(2)
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url))

function parseFlags(argv) {
  const flags = { srcDir: null, dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--src-dir') flags.srcDir = argv[++i]
    else if (a === '--dry-run') flags.dryRun = true
  }
  return flags
}

const { srcDir: srcDirOverride, dryRun } = parseFlags(process.argv.slice(2))
const SRC_DIR = resolve(srcDirOverride || join(__dirname, '..', 'src'))

// ----------------------------------------------------------------------
// Tiny lexer-aware helpers (lifted in spirit from
// `lint-tests-state-file-path.mjs`). Regex is fine here because the
// patterns we care about are stable — destructure-on-one-or-many-lines,
// super({...}) in the constructor body.
// ----------------------------------------------------------------------

function findMatchingBracket(src, openIdx, open, close) {
  let depth = 0
  let i = openIdx
  let inStr = null
  while (i < src.length) {
    const ch = src[i]
    const prev = src[i - 1]
    if (inStr) {
      if (ch === inStr && prev !== '\\') inStr = null
    } else if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
    } else if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i)
      i = nl === -1 ? src.length : nl
      continue
    } else if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      i = end === -1 ? src.length : end + 2
      continue
    } else if (ch === open) {
      depth++
    } else if (ch === close) {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

// Comment stripping lives in ./lib/strip-comments.mjs (#7248). This file used to
// carry its own scanner. It was string-aware but not REGEX-aware, so a regex
// literal containing a quote — `/(["])/g` — put it into a phantom string state
// and it stopped stripping, so comment text survived as if it were code. The
// other direction is worse and is what the test suite pins: in `/\/*$/` the
// `\/` leaves a `/` and the next character is `*`, so the scanner reads a BLOCK
// COMMENT OPEN and blanks to EOF — a real offending subclass below such a line
// became invisible and this lint reported "0 session subclass(es)". Both are the
// same defect #7249 fixed in the entry-point lint, and the reason a character
// scanner cannot do this job: telling a regex literal from division needs the
// grammar.
//
// The shared implementation blanks comments while preserving every offset, which
// is strictly stronger than what this file needs — `lineOf` below only requires
// line numbers to line up.

// Extract the set of destructure keys from a `{ ... }` block. Handles
// trailing commas, default values (`= foo`), rename (`a: b` — rare here),
// and inline comments (already stripped).
function extractDestructureKeys(block) {
  // block includes the surrounding braces. Trim them.
  const inner = block.slice(1, -1)
  const keys = new Set()
  let depth = 0
  let parenDepth = 0
  let bracketDepth = 0
  let inStr = null
  let buf = ''
  const flush = () => {
    let token = buf.trim()
    buf = ''
    if (!token) return
    // Strip default-value clause: `foo = bar` → `foo`
    const eqIdx = token.indexOf('=')
    if (eqIdx !== -1) token = token.slice(0, eqIdx).trim()
    // Strip type annotation (defensive — server is JS, no TS): `foo: bar`
    const colonIdx = token.indexOf(':')
    if (colonIdx !== -1) token = token.slice(0, colonIdx).trim()
    // Strip rest spread: `...rest` — not a forwardable key, skip.
    if (token.startsWith('...')) return
    if (/^[A-Za-z_$][\w$]*$/.test(token)) keys.add(token)
  }
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    const prev = inner[i - 1]
    if (inStr) {
      buf += ch
      if (ch === inStr && prev !== '\\') inStr = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; buf += ch; continue }
    if (ch === '{') depth++
    else if (ch === '}') depth--
    else if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth--
    else if (ch === '[') bracketDepth++
    else if (ch === ']') bracketDepth--
    if (ch === ',' && depth === 0 && parenDepth === 0 && bracketDepth === 0) {
      flush()
      continue
    }
    buf += ch
  }
  flush()
  return keys
}

// Extract the set of keys passed in a `super({ key1, key2: foo, ... })`
// call. Same parser as the destructure — shorthand `{ a }` and explicit
// `{ a: b }` both register `a` (which is the key BaseSession sees).
function extractObjectKeys(block) {
  return extractDestructureKeys(block)
}

// ----------------------------------------------------------------------
// BaseSession opt parsing
// ----------------------------------------------------------------------

function parseBaseSessionOpts(baseSessionPath) {
  const src = readFileSync(baseSessionPath, 'utf8')
  const stripped = strip(src, baseSessionPath)
  // Anchor on `export class BaseSession` (the class we care about — the
  // file may export helpers and constants too).
  const classIdx = stripped.indexOf('export class BaseSession')
  if (classIdx === -1) {
    throw new Error(`Could not find "export class BaseSession" in ${baseSessionPath}`)
  }
  // Find the `constructor(` after the class declaration.
  const ctorIdx = stripped.indexOf('constructor(', classIdx)
  if (ctorIdx === -1) {
    throw new Error(`Could not find constructor() in BaseSession at ${baseSessionPath}`)
  }
  // The constructor takes a single destructured object: `constructor({ ... } = {})`.
  // Find the `{` that opens the destructure.
  const parenOpen = stripped.indexOf('(', ctorIdx)
  const braceOpen = stripped.indexOf('{', parenOpen)
  if (braceOpen === -1) {
    throw new Error(`Could not find destructure { in BaseSession constructor`)
  }
  const braceClose = findMatchingBracket(stripped, braceOpen, '{', '}')
  if (braceClose === -1) {
    throw new Error(`Unbalanced braces in BaseSession constructor`)
  }
  const block = stripped.slice(braceOpen, braceClose + 1)
  return extractDestructureKeys(block)
}

// #5367: parse the `BASE_SESSION_OPT_KEYS = [ ... ]` array literal exported by
// base-session.js. This array is the runtime source of truth that
// `buildBaseSessionOpts()` iterates, so the lint asserts it stays in lockstep
// with the constructor destructure (parseBaseSessionOpts above). If the two
// drift — a key added to the ctor but not the array, or vice-versa — the
// picker would silently stop forwarding it, re-arming the middle-layer trap.
// Returns { keys: Set<string>, order: string[] }.
function parseBaseSessionOptKeysArray(baseSessionPath) {
  const src = readFileSync(baseSessionPath, 'utf8')
  const stripped = strip(src, baseSessionPath)
  const declIdx = stripped.indexOf('BASE_SESSION_OPT_KEYS')
  if (declIdx === -1) {
    throw new Error(`Could not find "BASE_SESSION_OPT_KEYS" in ${baseSessionPath}`)
  }
  const bracketOpen = stripped.indexOf('[', declIdx)
  if (bracketOpen === -1) {
    throw new Error(`Could not find [ opening BASE_SESSION_OPT_KEYS array`)
  }
  const bracketClose = findMatchingBracket(stripped, bracketOpen, '[', ']')
  if (bracketClose === -1) {
    throw new Error(`Unbalanced brackets in BASE_SESSION_OPT_KEYS array`)
  }
  const inner = stripped.slice(bracketOpen + 1, bracketClose)
  const order = []
  const keys = new Set()
  for (const m of inner.matchAll(/['"`]([A-Za-z_$][\w$]*)['"`]/g)) {
    order.push(m[1])
    keys.add(m[1])
  }
  return { keys, order }
}

// ----------------------------------------------------------------------
// Subclass scanning
// ----------------------------------------------------------------------

// Root session base classes. Every class whose `extends` chain reaches one of
// these — transitively — is a session subclass the opt-forwarding rule applies
// to. The full set is discovered by fixpoint (discoverSessionBases) so the
// SECOND middle layer is analyzed too: DockerSdkSession extends SdkSession, the
// four ClaudeByokSession variants (Anthropic-compatible/DeepSeek/Ollama/
// docker-byok), and DockerSession extends CliSession (audit P2-1). The old fixed
// regex matched only the two roots, so those six were invisible to the lint.
const ROOT_SESSION_BASES = ['BaseSession', 'JsonlSubprocessSession']

// Ancestors whose descendants must NOT forward via the buildBaseSessionOpts()
// picker: ClaudeByokSession reads provider-local opts (mcpConfigPath /
// mcpToolCallTimeoutMs / mcpStartCapMs) off the RAW opts object, which the
// picker — copying only the 20 BASE_SESSION_OPT_KEYS — would silently drop. A
// spread/positional super forwards them. #5367 moved the middle-layer trap from
// base opts onto these provider-local opts (audit P2-1, second finding). The ban
// applies to EVERY transitive descendant (a grandchild via the picker drops the
// opts one level deeper), not just direct children — ClaudeByokSession itself is
// exempt: it IS the consumer and correctly uses the picker toward BaseSession.
const PICKER_FORBIDDEN_ANCESTORS = ['ClaudeByokSession']

// Matches a class with an `extends` clause in either of its two spellings (#9558):
//   - a declaration:      `[export] class X extends Y`   (any indentation — the
//     factory-defined AnthropicCompatibleSession is a plain `class`, not exported);
//   - a class EXPRESSION: `[export] const|let|var X = class [Inner] extends Y`.
// For an expression the lint reports the BINDING `X`, not the optional inner name:
// `X` is the name the rest of the program imports, extends and greps for, while
// `Inner` is visible only inside the class body.
//
// Groups: 1 = expression binding, 2 = its `class` keyword, 3 = declaration `class`
// keyword, 4 = declaration name, 5 = parent. The `d` flag gives the keyword offset,
// which is what the AST roster is keyed on.
const IDENT = '[A-Za-z_$][\\w$]*'
function buildClassRegex(parentAlt) {
  return new RegExp(
    `(?<![\\w$])(?:export\\s+)?(?:` +
      `(?:const|let|var)\\s+(${IDENT})\\s*=\\s*(class)(?:\\s+${IDENT})?` +
      `|(class)\\s+(${IDENT}))` +
    `\\s+extends\\s+(${parentAlt})\\b`,
    'dg',
  )
}
const ANY_CLASS_RE = buildClassRegex(IDENT)

/**
 * Every class the regex matcher sees in `stripped`, as
 * `{ className, parent, index, keywordIdx }`. A hit whose `class` keyword is not a
 * real class in the parse tree (`realClass`, the AST roster's keyword offsets) is
 * dropped: it is text inside a string, a template or JSX, not a class.
 */
function classMatches(stripped, re, realClass) {
  const out = []
  for (const m of stripped.matchAll(re)) {
    const kw = (m.indices[2] || m.indices[3])[0]
    if (!realClass.has(kw)) continue
    out.push({ className: m[1] || m[4], parent: m[5], index: m.index, keywordIdx: kw })
  }
  return out
}

/** Collect every `class X extends Y` edge ({ child, parent }) across all sources. */
function collectClassEdges(files) {
  const edges = []
  for (const { stripped, realClass } of files) {
    for (const m of classMatches(stripped, ANY_CLASS_RE, realClass)) {
      edges.push({ child: m.className, parent: m.parent })
    }
  }
  return edges
}

/**
 * Transitive descendant closure by fixpoint: starting from `seeds`, repeatedly
 * add any `class X extends Y` whose Y is a seed or already-collected descendant,
 * until closure. `includeSeeds` controls whether the seeds themselves are in the
 * result (true for session-base discovery — the roots ARE bases; false for the
 * picker ban — the ancestor itself is exempt, only its descendants are banned).
 */
function descendantClosure(edges, seeds, { includeSeeds }) {
  const seedSet = new Set(seeds)
  const out = new Set(includeSeeds ? seeds : [])
  let changed = true
  while (changed) {
    changed = false
    for (const { child, parent } of edges) {
      if ((seedSet.has(parent) || out.has(parent)) && !out.has(child)) {
        out.add(child)
        changed = true
      }
    }
  }
  return out
}

/** Build a `class X extends <one of baseNames>` global matcher (see buildClassRegex). */
function buildSessionClassRegex(baseNames) {
  const alt = [...baseNames].map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  return buildClassRegex(alt)
}

function lineOf(src, idx) {
  return src.slice(0, idx).split('\n').length
}

// Find the comment line `// lint-ignore-opt-forwarding: a,b,c` (if any)
// in the few lines immediately preceding the class declaration. `lineNo`
// is the 1-indexed line number of the class declaration in the ORIGINAL
// source (matches strippedSrc's line numbers because stripComments
// preserves newlines). Returns a Set of allow-listed opt names.
function findIgnoreList(origSrc, lineNo) {
  const origLines = origSrc.split('\n')
  // origLines is 0-indexed; the class declaration is at origLines[lineNo - 1].
  // Walk backwards starting from the line above.
  const ignore = new Set()
  for (let i = lineNo - 2; i >= 0; i--) {
    const raw = origLines[i]
    const trimmed = raw.trim()
    if (trimmed === '') continue
    if (trimmed.startsWith('//')) {
      const m = trimmed.match(/lint-ignore-opt-forwarding\s*:\s*(.+)$/)
      if (m) {
        for (const k of m[1].split(',')) {
          const key = k.trim()
          if (key) ignore.add(key)
        }
      }
      continue
    }
    if (trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.endsWith('*/')) continue
    // First non-comment line — stop searching upward.
    break
  }
  return ignore
}

function findConstructorBlock(strippedSrc, classDeclIdx) {
  // Locate the `{` opening the class body, then the `constructor(` inside.
  // #8274: "could not find the class body" and "the class has no constructor" are
  // different facts. The first is the parser losing the class (a nested template
  // literal unbalances findMatchingBracket) and must not read as the second, which
  // is a legitimate skip.
  const classBodyOpen = strippedSrc.indexOf('{', classDeclIdx)
  if (classBodyOpen === -1) return { unbalanced: true }
  const classBodyClose = findMatchingBracket(strippedSrc, classBodyOpen, '{', '}')
  if (classBodyClose === -1) return { unbalanced: true }
  const body = strippedSrc.slice(classBodyOpen, classBodyClose + 1)
  const ctorOffsetInBody = body.indexOf('constructor(')
  if (ctorOffsetInBody === -1) return null
  const ctorAbsIdx = classBodyOpen + ctorOffsetInBody
  return { ctorAbsIdx, classBodyClose }
}

function analyzeClass(filePath, origSrc, strippedSrc, classDeclIdx, className) {
  const block = findConstructorBlock(strippedSrc, classDeclIdx)
  if (block && block.unbalanced) return { skipped: true, reason: 'unbalanced class body' }
  if (!block) {
    return { skipped: true, reason: 'no constructor found' }
  }
  const { ctorAbsIdx } = block
  // Find the constructor arg list. Two shapes:
  //   constructor({ a, b } = {}) — legacy hand-rolled destructure
  //   constructor(opts = {})     — #5367 single-arg picker style
  const parenOpen = strippedSrc.indexOf('(', ctorAbsIdx)
  const parenClose = findMatchingBracket(strippedSrc, parenOpen, '(', ')')
  if (parenClose === -1) return { skipped: true, reason: 'unbalanced ctor parens' }
  const args = strippedSrc.slice(parenOpen + 1, parenClose).trim()
  const hasDestructureArg = args.startsWith('{')

  // Legacy destructure keys (only meaningful when the ctor destructures its
  // arg). For single-arg `constructor(opts = {})` there's nothing to check on
  // the destructure side — coverage is proven by the super() shape instead.
  let destructureKeys = null
  if (hasDestructureArg) {
    const destructureOpenAbs = strippedSrc.indexOf('{', parenOpen)
    const destructureCloseAbs = findMatchingBracket(strippedSrc, destructureOpenAbs, '{', '}')
    if (destructureCloseAbs === -1) return { skipped: true, reason: 'unbalanced destructure' }
    const destructureBlock = strippedSrc.slice(destructureOpenAbs, destructureCloseAbs + 1)
    destructureKeys = extractDestructureKeys(destructureBlock)
  }

  // Find the super(...) call in the constructor body.
  const ctorBodyOpen = strippedSrc.indexOf('{', parenClose)
  const ctorBodyClose = findMatchingBracket(strippedSrc, ctorBodyOpen, '{', '}')
  if (ctorBodyClose === -1) return { skipped: true, reason: 'unbalanced ctor body' }
  const ctorBody = strippedSrc.slice(ctorBodyOpen, ctorBodyClose + 1)

  // Locate `super(` — there should be exactly one, at the top of the body.
  const superMatch = ctorBody.match(/super\s*\(/)
  if (!superMatch) return { skipped: true, reason: 'no super() call' }
  const superOpenInBody = ctorBody.indexOf(superMatch[0]) + superMatch[0].length - 1
  const superOpenAbs = ctorBodyOpen + superOpenInBody
  const superCloseAbs = findMatchingBracket(strippedSrc, superOpenAbs, '(', ')')
  if (superCloseAbs === -1) return { skipped: true, reason: 'unbalanced super()' }
  const superArgs = strippedSrc.slice(superOpenAbs + 1, superCloseAbs).trim()

  const classDeclLine = lineOf(strippedSrc, classDeclIdx)
  const ctorLine = lineOf(strippedSrc, ctorAbsIdx)

  // #5367: `super(buildBaseSessionOpts(...))` — the sanctioned picker. Coverage
  // of every BaseSession opt is guaranteed by the picker copying every key in
  // BASE_SESSION_OPT_KEYS, which main() has already asserted equals the ctor
  // destructure. Per-subclass `overrides` only ADD or replace values; they
  // cannot drop a key. So this shape is compliant-by-construction.
  if (/^buildBaseSessionOpts\s*\(/.test(superArgs)) {
    return { className, compliant: 'picker', classDeclLine, ctorLine }
  }

  // super(opts) or super({ ...opts, ... }) — every opt forwarded by reference.
  if (superArgs.startsWith('...') || /^[A-Za-z_$][\w$]*$/.test(superArgs)) {
    return { skipped: true, reason: 'super forwards rest-spread/positional' }
  }

  // super({ ...explicit object literal... }) — the legacy hand-rolled path AND
  // the shape a regression would take in a single-arg ctor (someone writes
  // `super({ cwd })` and silently drops the rest). Analyze per-key below.
  if (superArgs.startsWith('{')) {
    const superBraceOpenAbs = strippedSrc.indexOf('{', superOpenAbs)
    const superBraceCloseAbs = findMatchingBracket(strippedSrc, superBraceOpenAbs, '{', '}')
    if (superBraceCloseAbs === -1) return { skipped: true, reason: 'unbalanced super({})' }
    const superBlock = strippedSrc.slice(superBraceOpenAbs, superBraceCloseAbs + 1)
    // `super({ ...identifier, ... })` spreads every opt — naturally immune.
    if (/\{\s*\.\.\.[A-Za-z_$]/.test(superBlock)) {
      return { skipped: true, reason: 'super spreads an identifier' }
    }
    const superKeys = extractObjectKeys(superBlock)
    return { className, destructureKeys, superKeys, classDeclLine, ctorLine }
  }

  // #5367: any other super() shape (e.g. `super(someOtherFn(opts))`) is NOT a
  // recognized safe forwarder and could silently drop keys. Flag it as an
  // offense rather than skipping (the pre-#5367 lint skipped these, which is
  // exactly the hole the picker would have slipped through).
  return { className, unrecognizedSuper: superArgs.slice(0, 60), classDeclLine, ctorLine }
}

// #8274: skip reasons that mean "this class needs no per-key analysis" — it
// inherits the parent constructor, or forwards every opt by spread/reference.
// Every OTHER skip reason (unbalanced brackets, no super() call) means the
// parser could not read the class, and the lint must not count it as checked.
const LEGIT_SKIP_REASONS = new Set([
  'no constructor found',
  'super forwards rest-spread/positional',
  'super spreads an identifier',
])

function walk(dir, acc = []) {
  for (const ent of readdirSync(dir)) {
    const p = join(dir, ent)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, acc)
    else if (st.isFile() && p.endsWith('.js')) acc.push(p)
  }
  return acc
}

// ----------------------------------------------------------------------
// Main
// ----------------------------------------------------------------------

function main() {
  const baseSessionPath = join(SRC_DIR, 'base-session.js')
  let baseOpts
  try {
    baseOpts = parseBaseSessionOpts(baseSessionPath)
  } catch (err) {
    console.error(`ERROR: failed to parse BaseSession opts from ${baseSessionPath}: ${err.message}`)
    process.exit(2)
  }
  if (baseOpts.size === 0) {
    console.error(`ERROR: parsed 0 opts from BaseSession at ${baseSessionPath} — parser is broken`)
    process.exit(2)
  }

  // #5367: the array `BASE_SESSION_OPT_KEYS` is what `buildBaseSessionOpts()`
  // iterates at runtime. Assert it equals the set parsed from the constructor
  // destructure — if they drift, the picker silently stops forwarding the
  // mismatched key(s), re-arming the middle-layer trap. This is the new drift
  // guard that replaces the per-subclass destructure check for picker classes.
  let optArray
  try {
    optArray = parseBaseSessionOptKeysArray(baseSessionPath)
  } catch (err) {
    console.error(`ERROR: failed to parse BASE_SESSION_OPT_KEYS from ${baseSessionPath}: ${err.message}`)
    process.exit(2)
  }
  if (optArray.keys.size === 0) {
    console.error(`ERROR: parsed 0 keys from BASE_SESSION_OPT_KEYS at ${baseSessionPath} — parser is broken`)
    process.exit(2)
  }
  {
    const inArrayNotCtor = [...optArray.keys].filter(k => !baseOpts.has(k))
    const inCtorNotArray = [...baseOpts].filter(k => !optArray.keys.has(k))
    if (inArrayNotCtor.length || inCtorNotArray.length) {
      console.error('ERROR: BASE_SESSION_OPT_KEYS has drifted from the BaseSession constructor destructure.')
      console.error(`  in ${baseSessionPath}`)
      if (inCtorNotArray.length) {
        console.error(`    In constructor but MISSING from BASE_SESSION_OPT_KEYS: ${inCtorNotArray.join(', ')}`)
      }
      if (inArrayNotCtor.length) {
        console.error(`    In BASE_SESSION_OPT_KEYS but MISSING from constructor: ${inArrayNotCtor.join(', ')}`)
      }
      console.error('')
      console.error('buildBaseSessionOpts() iterates BASE_SESSION_OPT_KEYS, so any key only in the')
      console.error('constructor would be silently dropped on its way to super() — the middle-layer')
      console.error('trap (feedback_jsonl_subprocess_middle_layer.md, bit #3224/#3231/#4790).')
      console.error('Fix: keep BASE_SESSION_OPT_KEYS in lockstep with the constructor destructure.')
      process.exit(2)
    }
  }

  const allFiles = walk(SRC_DIR)
  // Collect every class→parent edge across ALL files (incl. base-session.js) so
  // both fixpoints see the full graph, then derive: the session-base closure
  // (roots + every transitive subclass → the scan matcher picks up direct AND
  // second-tier subclasses) and the picker-ban set (every transitive descendant
  // of a forbidden ancestor, ancestor itself exempt).
  const parsed = allFiles.map((file) => {
    const origSrc = readFileSync(file, 'utf8')
    const roster = rosterOf(origSrc, file)
    return {
      file,
      origSrc,
      stripped: strip(origSrc, file),
      roster,
      realClass: new Set(roster.map(r => r.keywordPos)),
    }
  })
  const classEdges = collectClassEdges(parsed)
  const sessionBases = descendantClosure(classEdges, ROOT_SESSION_BASES, { includeSeeds: true })
  const pickerForbidden = descendantClosure(classEdges, PICKER_FORBIDDEN_ANCESTORS, { includeSeeds: false })
  const classRe = buildSessionClassRegex(sessionBases)

  const files = parsed.filter(p => !p.file.endsWith('/base-session.js'))
  const offenders = []
  let analyzedCount = 0
  // #8274 floor: every class the matcher VISITS must be analyzed or skipped for a
  // legitimate reason; one the parser could not read lands here.
  const unreadable = []
  let visitedCount = 0  // every class the matcher reached, analyzed or skipped for any reason
  const visitedKeywords = new Map()  // file -> Set of `class` keyword offsets the matcher reached

  for (const { file, origSrc, stripped: strippedSrc, realClass } of files) {
    const visited = new Set()
    visitedKeywords.set(file, visited)
    for (const m of classMatches(strippedSrc, classRe, realClass)) {
      const className = m.className
      // Report and look for the ignore comment at the START of the statement
      // (`export const X = class ...`); analyze from the `class` keyword, whose
      // next `{` opens the class body for a declaration and an expression alike.
      const declLine = lineOf(strippedSrc, m.index)
      const ignore = findIgnoreList(origSrc, declLine)
      const analysis = analyzeClass(file, origSrc, strippedSrc, m.keywordIdx, className)
      visitedCount++
      visited.add(m.keywordIdx)
      if (analysis.skipped) {
        if (!LEGIT_SKIP_REASONS.has(analysis.reason)) {
          unreadable.push({ file, line: declLine, className, reason: analysis.reason })
        }
        continue
      }
      analyzedCount++

      // #5367: `super(buildBaseSessionOpts(...))` — compliant by construction
      // for BASE opts (coverage guaranteed by the array-vs-ctor assertion above
      // + the picker copying every key). Counts as analyzed-and-ok — UNLESS the
      // parent reads provider-local opts off raw opts (audit P2-1), where the
      // picker drops them.
      if (analysis.compliant === 'picker') {
        // Banned for EVERY transitive descendant of a forbidden ancestor, not
        // just direct children — a grandchild via the picker drops the
        // provider-local opts one level deeper.
        if (pickerForbidden.has(className)) {
          offenders.push({ file, line: declLine, className, pickerForbidden: true })
        }
        continue
      }

      // #5367: an unrecognized super() shape (not the picker, not a bare
      // identifier/spread, not an object literal) could silently drop keys.
      if (analysis.unrecognizedSuper !== undefined) {
        offenders.push({
          file,
          line: declLine,
          className,
          unrecognizedSuper: analysis.unrecognizedSuper,
        })
        continue
      }

      // Legacy / hand-rolled `super({ ... })` object-literal path: every
      // BaseSession opt must appear in the super() object (and, when the ctor
      // destructures its arg, in the destructure too).
      const { destructureKeys, superKeys } = analysis
      const missingDestructure = []
      const missingSuper = []
      for (const opt of baseOpts) {
        if (ignore.has(opt)) continue
        // destructureKeys is null for single-arg `constructor(opts = {})` —
        // there's no destructure to check, only the super() object.
        if (destructureKeys && !destructureKeys.has(opt)) missingDestructure.push(opt)
        // Only flag missing-from-super if it's NOT also missing from
        // destructure (avoids double-reporting; the destructure miss
        // is the root cause and the super miss is its symptom).
        else if (!superKeys.has(opt)) missingSuper.push(opt)
      }
      if (missingDestructure.length || missingSuper.length) {
        offenders.push({
          file,
          line: declLine,
          className,
          missingDestructure,
          missingSuper,
        })
      }
    }
  }

  // The AST floor (#9558). Built from the PARSE TREE of the ORIGINAL source, so it
  // shares nothing with strip(), the class regexes or the closure above: a class
  // that is really in the code and descends from a session base, but that the
  // matcher never reached, is a class this lint did not check.
  const astEdges = []
  for (const { roster } of parsed) {
    for (const r of roster) if (r.name && r.parent) astEdges.push({ child: r.name, parent: r.parent })
  }
  const astSessionBases = descendantClosure(astEdges, ROOT_SESSION_BASES, { includeSeeds: true })
  const missed = []
  for (const { file, roster } of files) {
    for (const r of roster) {
      if (r.parent && astSessionBases.has(r.parent) && !visitedKeywords.get(file).has(r.keywordPos)) {
        missed.push({ file, line: r.line, className: r.name || '<anonymous>', parent: r.parent })
      }
    }
  }

  // The floor. Exit 2 ("the lint could not do its job"), never 1 and never
  // softened by --dry-run: a class this lint did not check is a class an OK says
  // nothing about. It has three parts, each aimed at a different way to lose a class:
  //
  //   1. `unreadable` (#8274): the matcher VISITED the class but the bracket parser
  //      could not read its body.
  //   2. `missed` (#9558): the class is really in the code (a node in the parse
  //      tree of the original text), descends from a session base by the AST's OWN
  //      closure, and the matcher never reached it — a shape the regexes do not
  //      spell (`export default class extends BaseSession`, `X = class extends ...`
  //      without a declaration keyword, a parent hidden behind such a class), or
  //      text the stripper damaged. The roster is read from the AST, not from raw
  //      text, so a class named only inside a comment, a string or JSX text is not
  //      in it: an earlier raw-text scan was removed in #9556 because it failed the
  //      lint on exactly that, and this half cannot return that false positive.
  //      (That removal also claimed no input could make stripped and raw text
  //      disagree. A JSX text node containing `/*` did — strip() is now JSX-aware,
  //      and this half is what catches the next such disagreement.)
  //   3. zero visits, below.
  //
  // What the floor does NOT cover, so nobody reads it as more: `base-session.js` is
  // exempt from the matcher and so from part 2 (as it always was); a class whose
  // `extends` operand is neither an identifier nor `a.b` — `mixin(BaseSession)`, a
  // conditional — gets no parent in the roster and is not floor-checked (the matcher
  // never saw those either); and a file that does not parse exits 2 in rosterOf
  // before any of this runs, because its tree cannot be trusted to list its classes.
  if (missed.length) {
    console.error('ERROR: the lint did not reach every session subclass in the parse tree (floor, #9558):')
    for (const u of missed) {
      console.error(`  ${u.file}:${u.line}  class ${u.className} extends ${u.parent}  — never visited by the matcher`)
    }
    console.error('A class the lint did not visit is a class it is not checking. Write it as')
    console.error('`class X extends <base>` or `const X = class extends <base>`, or fix the matcher;')
    console.error('do not lower this floor.')
  }
  if (unreadable.length) {
    console.error('ERROR: the lint could not read every session subclass it matched (floor, #8274):')
    for (const u of unreadable) {
      console.error(`  ${u.file}:${u.line}  class ${u.className}  — parser skipped it (${u.reason})`)
    }
    console.error('A class the lint cannot read is a class it is not checking. Fix the parser or the source shape;')
    console.error('do not lower this floor.')
  }
  if (missed.length || unreadable.length) process.exit(2)
  // Zero visits: the matcher (buildSessionClassRegex or the base-class closure) found
  // no session subclass at all, so nothing was checked. Counts VISITS, not
  // `analyzedCount`: a tree whose classes all legitimately skip was still read.
  if (visitedCount === 0) {
    console.error(`ERROR: the lint matched no session subclass under ${SRC_DIR}, so it checked nothing (floor, #8274).`)
    console.error('Every provider session extends BaseSession; a match of zero means the class matcher or the')
    console.error('base-class closure regressed. Fix it; do not lower this floor.')
    process.exit(2)
  }

  if (offenders.length) {
    console.error('ERROR: the following session subclasses drop BaseSession opts on their way to super():')
    console.error('')
    for (const o of offenders) {
      console.error(`  ${o.file}:${o.line}  class ${o.className}`)
      if (o.pickerForbidden) {
        console.error('    Uses super(buildBaseSessionOpts(...)) but descends from ClaudeByokSession,')
        console.error('    which reads provider-local opts (mcpConfigPath / mcpToolCallTimeoutMs /')
        console.error('    mcpStartCapMs) off raw opts — the picker copies only BASE_SESSION_OPT_KEYS and')
        console.error('    would silently drop them. Forward with super({ ...opts, <overrides> }) instead.')
        continue
      }
      if (o.unrecognizedSuper !== undefined) {
        console.error(`    Unrecognized super() shape: super(${o.unrecognizedSuper}...)`)
        console.error('    Expected super(buildBaseSessionOpts(opts, { ...overrides })), super(opts),')
        console.error('    super({ ...opts }), or an explicit super({ <every BaseSession opt> }).')
        continue
      }
      if (o.missingDestructure && o.missingDestructure.length) {
        console.error(`    Missing from constructor destructure: ${o.missingDestructure.join(', ')}`)
      }
      if (o.missingSuper && o.missingSuper.length) {
        console.error(`    Destructured but not forwarded via super(): ${o.missingSuper.join(', ')}`)
      }
    }
    console.error('')
    console.error('This is the "middle-layer trap" documented in project memory as')
    console.error('  feedback_jsonl_subprocess_middle_layer.md')
    console.error('and previously bit #3224, #3231, #4790.')
    console.error('')
    console.error('Fix: add the missing key to both the constructor destructure list AND the')
    console.error('super({ ... }) call. Or, if the omission is deliberate, annotate the class')
    console.error('with `// lint-ignore-opt-forwarding: <key1>,<key2>` immediately above the')
    console.error('class declaration and explain why in a comment.')
    if (dryRun) process.exit(0)
    process.exit(1)
  }

  console.log(
    `OK: ${analyzedCount} session subclass(es) forward all ${baseOpts.size} BaseSession opt(s) ` +
    `(or are explicitly whitelisted).`,
  )
}

main()
