/**
 * The import scanner the freshness isolation proofs share: what a source file
 * imports, which of that a rule set allows, and which forbidden names it uses.
 * Registers no tests.
 *
 * Two readers of the same question. `scanSource` reads imports with regexes over
 * comment-stripped text; `parsedSpecifiers` reads them off a parse tree and is the
 * oracle for it (`scannerGaps`), because a string holding `/*` blanks real imports
 * for the regexes (#9384). `scanParsed` takes the parse tree as the source of truth,
 * and `relativeClosure` uses it to follow every relative import from a set of files.
 *
 * A rule set is `{ builtins, packages, words, dirs?, files?, within?, anyRelative?, allowWords? }`:
 * `builtins` and `packages` are the only bare specifiers allowed; a relative import is allowed when its
 * target is directly inside one of `dirs`, is one of `files`, is inside (at any depth) one of `within`, or
 * when `anyRelative` is set; `words` is the pattern of forbidden names, minus the lower-cased `allowWords`.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { parse as acornParse } from 'acorn'

/**
 * Regex comment strip, for IMPORT EXTRACTION ONLY (`importSpecifiers`, whose output the acorn oracle `scannerGaps` checks).
 * Never use it for a word or name scan: it takes the code between a string holding `/*` and a later string holding `*`+`/`
 * for a comment, so a `fetch` or an import placed there is blanked and the scan passes over it (#9386). Use
 * `stripCommentsParsed` for any name scan and `parsedSpecifiers` for specifiers.
 */
export function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

/**
 * `text` with every comment blanked (newlines kept), the comments found by the parser rather than by regexes: a
 * string holding `/*` or `//` is never taken for one, so the code after it is still read. Throws when `text` does not parse.
 */
export function stripCommentsParsed(text) {
  const ranges = []
  acornParse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, onComment: (_block, _t, start, end) => ranges.push([start, end]) })
  let out = ''
  let at = 0
  for (const [start, end] of ranges) {
    out += text.slice(at, start) + text.slice(start, end).replace(/[^\n]/g, ' ')
    at = end
  }
  return out + text.slice(at)
}

/** The import specifiers the scanner sees in a source text (regexes over the comment-stripped text). */
export function importSpecifiers(text) {
  const code = stripComments(text)
  return [...code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g), ...code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g), ...code.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g), ...code.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
}

/** Every module specifier a parsed file names: static imports, re-exports, and import()/require() calls. A call whose argument is not a literal is `<non-literal>`. */
export function parsedSpecifiers(text) {
  const out = []
  const ast = acornParse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true })
  const literal = (n) => (n && n.type === 'Literal' && typeof n.value === 'string' ? n.value : '<non-literal>')
  const walk = (n) => {
    if (!n || typeof n.type !== 'string') return
    if (n.type === 'ImportDeclaration' || n.type === 'ExportAllDeclaration' || (n.type === 'ExportNamedDeclaration' && n.source)) out.push(literal(n.source))
    else if (n.type === 'ImportExpression') out.push(literal(n.source))
    else if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'require') out.push(literal(n.arguments[0]))
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(walk)
      else if (v && typeof v === 'object') walk(v)
    }
  }
  walk(ast)
  return out
}

const FS_MODULES = new Set(['fs', 'node:fs'])

/**
 * Every use of the promises API of `fs`, read off the parse tree (#9313): a named import of `promises` from `fs` or
 * `node:fs`, a `.promises` / `['promises']` member access, and a destructured `promises` key. The freshness code is
 * synchronous and the dynamic trap patches only the synchronous entry points, so the promises API is excluded here
 * instead. It reads LITERAL spellings only (a template literal with no expressions counts). A computed key that is not a
 * literal (`fs[k]`, `'prom' + 'ises'`) or `Reflect.get(fs, 'promises')` cannot be read statically. An import of `fs/promises` is a bare specifier the builtins allow-list already rejects. A computed key that is

 */
export function promisesUses(text) {
  const out = []
  const ast = acornParse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true })
  const keyName = (n, computed) => (!computed && n.type === 'Identifier' ? n.name : n.type === 'Literal' ? n.value : n.type === 'TemplateLiteral' && n.expressions.length === 0 ? n.quasis[0].value.cooked : null)
  const walk = (n) => {
    if (!n || typeof n.type !== 'string') return
    if (n.type === 'ImportDeclaration' && FS_MODULES.has(n.source.value)) {
      for (const sp of n.specifiers) if (sp.type === 'ImportSpecifier' && keyName(sp.imported, false) === 'promises') out.push("a named import of 'promises' from fs")
    } else if (n.type === 'ExportNamedDeclaration' && n.source && FS_MODULES.has(n.source.value)) {
      for (const sp of n.specifiers) if (keyName(sp.local, false) === 'promises') out.push("a re-export of 'promises' from fs")
    } else if (n.type === 'MemberExpression' && keyName(n.property, n.computed) === 'promises') out.push('a .promises member access')
    else if (n.type === 'Property' && keyName(n.key, n.computed) === 'promises') out.push("a 'promises' key")
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(walk)
      else if (v && typeof v === 'object') walk(v)
    }
  }
  walk(ast)
  return out
}

/** The specifiers the parser finds that the scanner does not, and the reverse; both empty when the scanner sees every import. */
export function scannerGaps(text) {
  const sorted = (a) => [...a].sort()
  const scanned = sorted(importSpecifiers(text))
  const parsed = sorted(parsedSpecifiers(text))
  const missing = [...parsed]
  const extra = []
  for (const s of scanned) {
    const i = missing.indexOf(s)
    if (i < 0) extra.push(s)
    else missing.splice(i, 1)
  }
  return { unseen: missing, phantom: extra }
}

/**
 * The files a scan covers: every entry of `dir`. An entry that is not a regular `.js` file (a subdirectory, a
 * symlink, an `.mjs` or `.cjs` module) would otherwise be silently never scanned, so it fails loudly instead.
 */
export function scannedFiles(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const bad = entries.filter((e) => !(e.isFile() && e.name.endsWith('.js'))).map((e) => e.name)
  assert.deepEqual(bad, [], `${dir} holds entries the scan would not read: ${bad.join(', ')}`)
  return entries.map((e) => path.join(dir, e.name)).sort()
}

const inside = (target, root) => target === root || target.startsWith(root + path.sep)

function relativeAllowed(target, rules) {
  return Boolean(rules.anyRelative) || (rules.dirs ?? []).includes(path.dirname(target)) || (rules.files ?? []).includes(target) || (rules.within ?? []).some((w) => inside(target, w))
}

/** The violation, if any, for one specifier named by `file`. */
function checkSpecifier(file, spec, rules) {
  if (spec === '<non-literal>') return 'imports a module by a computed name the scan cannot follow'
  if (spec.startsWith('.')) return relativeAllowed(path.resolve(path.dirname(file), spec), rules) ? null : `imports ${spec}`
  return rules.packages.has(spec) || rules.builtins.has(spec) ? null : `imports ${spec}`
}

/** The first forbidden name `code` uses that the rule set does not allow, or null. */
function forbiddenWord(code, rules) {
  if (!rules.allowWords) return rules.words.exec(code)?.[0] ?? null
  const all = new RegExp(rules.words.source, rules.words.flags.includes('g') ? rules.words.flags : `${rules.words.flags}g`)
  for (const m of code.matchAll(all)) if (!rules.allowWords.has(m[0].toLowerCase())) return m[0]
  return null
}

/** What a source text imports, and every forbidden name it uses (specifiers read with regexes). */
export function scanSource(file, text, rules) {
  const violations = []
  for (const spec of importSpecifiers(text)) {
    const v = checkSpecifier(file, spec, rules)
    if (v) violations.push(v)
  }
  for (const use of promisesUses(text)) violations.push(`uses the promises API: ${use}`)
  const word = forbiddenWord(stripCommentsParsed(text), rules)
  if (word) violations.push(`uses ${word}`)
  return violations
}

/** The same as `scanSource`, with the specifiers read off a parse tree: a computed one is a violation. */
export function scanParsed(file, text, rules) {
  const violations = []
  for (const spec of parsedSpecifiers(text)) {
    const v = checkSpecifier(file, spec, rules)
    if (v) violations.push(v)
  }
  for (const use of promisesUses(text)) violations.push(`uses the promises API: ${use}`)
  const word = forbiddenWord(stripCommentsParsed(text), rules)
  if (word) violations.push(`uses ${word}`)
  return violations
}

/**
 * Every file reachable from `starts` by following relative specifiers (static imports, `export ... from`,
 * `import()` and `require()`, read off a parse tree and resolved with `path.resolve`). `files` maps each
 * absolute path to its text; `problems` names what the walk could not follow: a computed specifier, a target
 * that cannot be read, a target that is not a `.js` file, or a file that does not parse.
 */
export function relativeClosure(starts, read = (f) => fs.readFileSync(f, 'utf8')) {
  const files = new Map()
  const problems = []
  const queue = starts.map((f) => path.resolve(f))
  while (queue.length) {
    const file = queue.pop()
    if (files.has(file)) continue
    let text
    try {
      text = read(file)
    } catch (err) {
      problems.push(`${file}: cannot be read (${err.code ?? err.name})`)
      continue
    }
    files.set(file, text)
    if (!file.endsWith('.js')) {
      problems.push(`${file}: is not a .js file, so its imports cannot be read`)
      continue
    }
    let specs
    try {
      specs = parsedSpecifiers(text)
    } catch (err) {
      problems.push(`${file}: does not parse (${err.message})`)
      continue
    }
    for (const spec of specs) {
      if (spec === '<non-literal>') problems.push(`${file}: imports a module by a computed name the scan cannot follow`)
      else if (spec.startsWith('.')) queue.push(path.resolve(path.dirname(file), spec))
    }
  }
  return { files, problems }
}
