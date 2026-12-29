#!/usr/bin/env node
/**
 * Lint: every argv sink is gated, catalogued, or provably safe (#7868).
 *
 * `utils/argv-safety.js` documents three correct shapes for a value that
 * reaches a spawned program's argv and is not a compile-time constant:
 *
 *   1. reject a leading dash / NUL / CR / LF — `assertSafeArgvValue` /
 *      `isSafeArgvValue`.
 *   2. a `--` terminator placed BEFORE the value, in a positional slot.
 *   3. the value fused into one argv token behind a fixed, non-dash-leading
 *      prefix (`--flag=<value>`, `key=<value>`) — the token can never be
 *      mistaken for a separate option regardless of the value's content.
 *
 * It had no gate: a sweep found the same defect four times (#7290, #7291,
 * #7295, #7342), each fixed one-off, each catching the ones before it missed.
 * This lint turns "someone remembers to sweep" into something CI enforces.
 *
 * ## What is scanned
 *
 * Every `spawn` / `spawnSync` / `execFile` / `execFileSync` call site in
 * `packages/server/src` (`node:child_process` / `child_process`, static or
 * dynamic `import`, named or namespace-imported), hardened git runner imports,
 * PLUS every function whose
 * name is `_buildArgs` or matches `/^build\w*Args$/` — the documented argv-
 * building contract point (`JsonlSubprocessSession._buildArgs`: "argv passed
 * to spawn()"). The second half matters because argv construction and the
 * actual `spawn()` call are routinely in DIFFERENT functions (a subclass
 * builds the array; the base class spawns it days — sometimes files — later),
 * which a lint scoped only to literal `spawn(...)` call sites would miss
 * entirely. `buildCodexArgs` / `GeminiSession._buildArgs` are exactly this
 * shape, and the acceptance criteria for this issue name a mutation to
 * `buildCodexArgs` as the thing this lint must catch — it does not call
 * `spawn` itself.
 *
 * `node-pty`'s own `<namespace>.spawn(file, args, opts)` is ALSO scanned
 * (#7935): it takes the exact same `(file, args, opts)` shape as
 * `child_process.spawn` and the same argv gets option-parsed by whatever the
 * spawned program does with it, so it is the same injection class, not a
 * different one. The binding is tracked however this codebase actually reaches
 * it — a static default/namespace/named import, a destructured
 * `const { spawn } = await import('node-pty')`, a `const ptyMod = await
 * import('node-pty')`, or (the dominant shape here — see
 * `claude-tui-session.js`'s `_spawnPty` and `user-shell-session.js`) a later
 * REASSIGNMENT of an already-`let`-declared binding inside a try/catch. Once
 * recognised, the argv-resolution/guard-detection logic below applies
 * unchanged — this was purely an import/binding-tracking gap.
 *
 * `exec` / `execSync` (the shell-STRING form) are deliberately NOT scanned:
 * that is shell-metacharacter injection, a different class with a different
 * fix (quoting, or avoiding a shell entirely), not argv-option injection.
 *
 * ## What counts as a "sink"
 *
 * The args array passed to a scanned call, or returned by a scanned
 * `_buildArgs`-shaped function, resolved as far as static analysis can:
 *   - an array literal,
 *   - a `const name = [...]` (or a ternary of two array literals, matching
 *     `buildCodexArgs`'s `threadId ? [...] : [...]`) followed by `name.push(...)`
 *     calls in the same function, in source order.
 * Anything else (a spread, a value returned from another function, a bare
 * identifier with no local declaration) cannot be resolved — the WHOLE call
 * is a sink requiring a guard or a catalogue entry, because the lint cannot
 * see what is inside it.
 *
 * Each resolved element is either PROVABLY CONSTANT (a string/number/boolean
 * literal, a template literal with no `${}`, or an identifier bound to a
 * module-scope `const` that is itself provably constant — recursively, one
 * level at a time) or FLAGGED. A flagged element must be one of:
 *   (a) shape 1 — the same value (matched by dotted identifier path, e.g.
 *       `spec.gitRepo.url`) is passed to `assertSafeArgvValue` / `isSafeArgvValue`
 *       (imported from `utils/argv-safety.js`) anywhere in the file, OR to a
 *       locally-defined one-hop WRAPPER function that itself calls one of
 *       those guards on ITS OWN first parameter (this is how `git-ops.js`'s
 *       `assertSafeRef` and `environments/backends/k8s.js`'s
 *       `assertGitRepoFieldSafe` are recognised without hardcoding their
 *       names). A template literal / string-concat that is NOT shape 3 is
 *       decomposed and each embedded expression must independently satisfy
 *       this (the `` `${baseSha}..${headRef}` `` pattern in `git-ops.js`).
 *   (b) shape 2 — a literal `'--'` element appears earlier in the SAME
 *       resolved array (same ternary branch's elements plus the shared push
 *       sequence).
 *   (c) shape 3 — the element is a template literal / `+`-concatenation whose
 *       leftmost static text is non-empty and does not start with `-`, so the
 *       resulting token can never be option-parsed regardless of the
 *       interpolated value.
 *   (d) an inline `// argv-safety-ignore: <reason>` comment on the line
 *       immediately above the flagged statement, OR
 *   (e) a matching entry in the `AUDITED_SINKS` catalogue exported by
 *       `utils/argv-safety.js` (`--catalogue` overrides the file read).
 *
 * ## Catalogue matching is whole-expression equality (#8112)
 *
 * A catalogue entry attests an argv element (or, for an unresolvable argv,
 * the whole spawn-like call) only when its normalised source text EQUALS the
 * entry's `match` — never merely CONTAINS it. Before #8112 this was a bare
 * substring check, so a wider expression built around an attested one —
 * `this._image || this._userSuppliedImageOverride`, a template literal
 * interpolating an attacker value alongside `this._image`, `attacker +
 * this._image` — passed as though it WERE `this._image`, the exact
 * `docs/false-safety-guards.md` "substring match standing in for a token
 * match" class (`#7290`, `#7291`). See `catalogueEntryMatchesFinding` for the
 * full matching contract, including the (safe, lint-derived-metadata-only)
 * site-prefix scoping an entry can still opt into.
 *
 * ## Opaque wrappers silently give up coverage (#8112)
 *
 * This lint can only reason about what it can SEE as source text. A
 * same-file helper that takes an already-built argv array as an opaque
 * parameter and forwards it to `spawn`/`execFile` — `_execFileDocker(args)`,
 * say — collapses however many element-level attestations the array's
 * construction site needed into ONE opaque call-site attestation at the
 * wrapper's own `spawn(...)` line (shape (e) above, since the array can no
 * longer be resolved element-by-element). Anything pushed onto that array
 * AFTER the wrapper is introduced — a new flag, a new interpolated value —
 * is then invisible to this lint: it sees only the wrapper's call, already
 * catalogued, and never looks inside the array-construction site again.
 *
 * This is not hypothetical: PR #8109's first pass added exactly this wrapper
 * to `DockerSession._startContainer` and collapsed 4 element-level
 * `argv-safety.js` entries into 1. Review caught it because a companion
 * mutant — `args.push('--hostname', this._hostnameOverride)` added after the
 * collapse — went undetected by both the lint and the same-file behavioural
 * test the wrapper was added to support; the same mutant against pre-PR code
 * (no wrapper) failed loudly. The PR reverted the wrapper rather than keep
 * it, and `_startContainer`'s argv is pinned by a `mock.module('child_process')`
 * behavioural test instead (`docker-session-start-container-argv.test.js`).
 *
 * A same-file wrapper around a sink is not wrong in general — `_spawnDocker`
 * in `docker-session.js` is exactly this shape and is deliberately audited
 * that way, one catalogue entry for the whole `spawn('docker', dockerArgs, ...)`
 * call — but it is a coverage trade-off, not a free refactor: it is safe only
 * when introducing it does not ALSO stop the array's construction site from
 * being independently, element-by-element audited (directly, if the wrapper
 * simply relays a `_buildArgs`-shaped function's return value — see
 * `resolvesToAuditedBuildArgs` above — or by a behavioural test with real
 * argv assertions otherwise, the way `_startContainer` ended up). Introducing
 * one is the moment to ask "what audits the array THIS wrapper now hides?",
 * not to assume the wrapper's own catalogue entry answers that question for
 * every future push into the array it wraps.
 *
 * ## Both directions (#7199, #7216, #7544, #7639)
 *
 * `AUDITED_SINKS` is checked both ways: every catalogued `{file, match}` must
 * still match some real, still-unresolved finding (otherwise the code moved
 * on and the entry is stale — remove it), and every real finding that isn't
 * shape 1/2/3/marker must be catalogued or it fails the build. A list that
 * only ever grows, or that nothing re-derives against the code, is exactly
 * the "roster checked in only one direction" shape docs/false-safety-guards.md
 * catalogues.
 *
 * Files are enumerated via `git ls-files` (not a filesystem walk) when
 * scanning the real repo (no `--src-dir` override) — a renamed/emptied source
 * root must fail loudly rather than silently report a clean tree, and
 * `git ls-files` cannot pass through anything the walk itself renamed away
 * from `packages/server/src`. `--src-dir` (used by the fixture tests) instead
 * walks the filesystem directly, since a fixture tree is not a git checkout.
 * Either path counts files scanned: 0 is a hard exit 2, and `--min-files` is
 * an additional floor for the real run.
 *
 * Exit codes:
 *   0 — no un-catalogued/un-guarded sink, and no stale catalogue entry.
 *   1 — at least one offender.
 *   2 — the lint could not do its job (bad flags, nothing scanned, the
 *       catalogue module failed to load, a source file failed to parse).
 *       Distinct from 1 on purpose — "the guard is broken" must never read as
 *       "the guard passed" or as "the code is dirty".
 *
 * Flags:
 *   --src-dir <path>   Directory to scan. REPEATABLE. Defaults to
 *                      packages/server/src, enumerated via `git ls-files`.
 *   --catalogue <path> Module exporting `AUDITED_SINKS`. Defaults to
 *                      packages/server/src/utils/argv-safety.js.
 *   --min-files <n>    Fail (exit 2) if fewer than n files were scanned.
 *   --dry-run          Print offenders without failing the exit code.
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve, relative, sep as pathSep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'

let ts
try {
  ({ default: ts } = await import('typescript'))
} catch (err) {
  console.error(`lint-argv-sinks: cannot load typescript: ${err.message}`)
  process.exit(2)
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..')
const DEFAULT_SRC_DIR = join(REPO_ROOT, 'packages', 'server', 'src')
const DEFAULT_CATALOGUE = join(DEFAULT_SRC_DIR, 'utils', 'argv-safety.js')

const CHILD_PROCESS_SOURCES = new Set(['child_process', 'node:child_process'])
// node-pty's `<namespace>.spawn(file, args, opts)` shares child_process's exact
// argv-injection shape (#7935) — a separate module source, tracked into the
// SAME spawnApiLocals/spawnNamespaces maps below since the downstream
// resolution/guard logic is shape-based, not module-based.
const PTY_MODULE_SOURCES = new Set(['node-pty'])
// `fork(modulePath, args, opts)` shares spawn's exact argv-injection shape —
// `args` becomes the child's `process.argv.slice(2)`, option-parsed by
// whatever the target module does with it — so it needs the same gate.
// Review #7929: absent from the original roster; supervisor.js's one real
// caller passes a literal `[]` today (so this addition finds zero new
// findings against the real repo), but the gap was structural, not
// content-dependent — a future dynamic-args fork() call would have shipped
// ungated and unnoticed.
const SPAWN_APIS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork'])
const GIT_RUNNER_APIS = new Map([
  ['execFileWithGitConfig', 'execFile'],
  ['execFileWithGitConfigSync', 'execFileSync'],
  ['spawnWithGitConfigSync', 'spawnSync'],
])
const GUARD_MODULE_SUFFIX = 'utils/argv-safety.js'
// `isGitShaRef` is a THIRD, stricter guard exported by argv-safety.js (hex-SHA
// only — a subset of what isSafeArgvValue accepts). supervisor.js validates
// its `known-good-ref` file contents with it before using the value in a git
// argv; recognising it here means that call site needs no catalogue entry.
const GUARD_NAMES = new Set(['assertSafeArgvValue', 'isSafeArgvValue', 'isGitShaRef'])
const IGNORE_MARKER = 'argv-safety-ignore'
// `_buildArgs` is JsonlSubprocessSession's documented contract name
// ("argv passed to spawn()"). `build*Args` (buildCodexArgs, buildClaudeCliArgs,
// buildGrepArgs) and `*Argv` (gitChangedServerFilesArgv, cloudflaredCreateArgv)
// are the same shape by two different local naming conventions — a function
// whose whole job is to return an argv array for a caller elsewhere to spawn.
const BUILD_ARGS_NAME = /^(?:_buildArgs|build\w*Args|\w*Argv)$/

/** Bad usage — the lint could not run. Exit 2, never 0 and never 1. */
function usageError(message) {
  console.error(`lint-argv-sinks: ${message}`)
  process.exit(2)
}

function parseArgs(argv) {
  const out = { srcDirs: [], catalogue: null, minFiles: null, dryRun: false }
  const needsValue = (flag, value) => {
    if (value === undefined) usageError(`${flag} requires a value`)
    return value
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--src-dir') out.srcDirs.push(needsValue(arg, argv[++i]))
    else if (arg === '--catalogue') out.catalogue = needsValue(arg, argv[++i])
    else if (arg === '--min-files') out.minFiles = Number(needsValue(arg, argv[++i]))
    else if (arg === '--dry-run') out.dryRun = true
    else usageError(`unknown argument ${JSON.stringify(arg)}`)
  }
  if (out.minFiles !== null && (!Number.isInteger(out.minFiles) || out.minFiles < 0)) {
    usageError('--min-files requires a non-negative integer')
  }
  return out
}

// ─── File enumeration ──────────────────────────────────────────────────────

function listFilesByWalk(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...listFilesByWalk(full))
    else if (entry.endsWith('.js')) out.push(full)
  }
  return out.sort()
}

function listFilesByGit(srcDir) {
  const rel = relative(REPO_ROOT, srcDir)
  let out
  try {
    out = execFileSync('git', ['ls-files', '--', rel], { cwd: REPO_ROOT, encoding: 'utf8' })
  } catch (err) {
    usageError(`git ls-files failed for ${rel}: ${err.message}`)
  }
  return out.split('\n').filter((l) => l.endsWith('.js')).map((l) => join(REPO_ROOT, l)).sort()
}

// ─── AST helpers ────────────────────────────────────────────────────────────

function parseFile(source, fileName) {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, /* setParentNodes */ true, ts.ScriptKind.JS)
}

/** forEachChild, but does not descend into a nested function/method body. */
function forEachChildSkipFunctions(node, cb) {
  node.forEachChild((child) => {
    cb(child)
    if (isFunctionLike(child)) return
    forEachChildSkipFunctions(child, cb)
  })
}

function forEachDescendant(node, cb) {
  cb(node)
  node.forEachChild((child) => forEachDescendant(child, cb))
}

function isFunctionLike(node) {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)
}

function enclosingFunction(node) {
  let cur = node.parent
  while (cur) {
    if (isFunctionLike(cur)) return cur
    cur = cur.parent
  }
  return null
}

function functionName(fn) {
  if (!fn) return null
  if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name) return fn.name.text
  if (ts.isMethodDeclaration(fn) && ts.isIdentifier(fn.name)) return fn.name.text
  if ((ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) && fn.parent && ts.isVariableDeclaration(fn.parent) &&
    ts.isIdentifier(fn.parent.name)) return fn.parent.name.text
  return null
}

function normText(node, source) {
  return source.slice(node.pos, node.end).trim().replace(/\s+/g, ' ')
}

function lineOf(node, sourceFile) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
}

/**
 * Dotted identifier path for an Identifier / `this` / non-computed
 * PropertyAccessExpression chain, else null.
 *
 * #7935 review: `this` was not recognised as a valid path BASE at all (only
 * `ts.isIdentifier` was), so `this._sessionId` resolved to `null` — silently
 * invisible to shape-1 guard matching on BOTH sides (a guard call on
 * `this._sessionId` never registered a key, and a sink element reading
 * `this._sessionId` could never look one up) regardless of an
 * `assertSafeArgvValue(this._sessionId, ...)` call sitting right next to it.
 * Confirmed live: `claude-tui-session.js`'s `_spawnPty` guards
 * `this._sessionId` this way, immediately before building the `--resume`/
 * `--session-id` argv — invisible to this lint until node-pty spawns became a
 * scanned sink surfaced it. `this` alone (bare, with no property access) is
 * never itself a legal path key — `pathKeyOf` is only ever called on the
 * FULL guard-argument / sink-element expression, and `this` as a whole
 * expression is not a valid argv value in this codebase.
 */
function pathKeyOf(node) {
  if (ts.isIdentifier(node)) return node.text
  if (node.kind === ts.SyntaxKind.ThisKeyword) return 'this'
  if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
    const base = pathKeyOf(node.expression)
    return base === null ? null : `${base}.${node.name.text}`
  }
  return null
}

// ─── Import tracking ────────────────────────────────────────────────────────

/**
 * @returns {{ spawnApiLocals: Map<string,string>, spawnNamespaces: Set<string>,
 *             guardLocals: Set<string> }}
 */
function collectImports(sourceFile) {
  const spawnApiLocals = new Map()
  const spawnNamespaces = new Set()
  const guardLocals = new Set()

  const fromChildProcess = (moduleText) => CHILD_PROCESS_SOURCES.has(moduleText)
  // #7935: node-pty is tracked into the SAME maps as child_process — its
  // `<namespace>.spawn(file, args, opts)` is the identical argv-injection
  // shape, so once the binding is recognised the downstream resolution/guard
  // logic needs no module-specific branch at all.
  const fromSpawnSource = (moduleText) => fromChildProcess(moduleText) || PTY_MODULE_SOURCES.has(moduleText)
  const fromArgvSafety = (moduleText) => moduleText.replace(/\\/g, '/').endsWith(GUARD_MODULE_SUFFIX)

  const handleNamedBindings = (namedBindings, moduleText) => {
    if (!namedBindings) return
    if (ts.isNamespaceImport(namedBindings)) {
      if (fromSpawnSource(moduleText)) spawnNamespaces.add(namedBindings.name.text)
      return
    }
    if (ts.isNamedImports(namedBindings)) {
      for (const spec of namedBindings.elements) {
        const imported = (spec.propertyName ?? spec.name).text
        const local = spec.name.text
        if (fromSpawnSource(moduleText) && SPAWN_APIS.has(imported)) spawnApiLocals.set(local, imported)
        // Hardened git runners preserve the caller's argv contract.
        if (moduleText.replace(/\\/g, '/').endsWith('/git-hardening.js') && GIT_RUNNER_APIS.has(imported)) {
          spawnApiLocals.set(local, GIT_RUNNER_APIS.get(imported))
        }
        if (fromArgvSafety(moduleText) && GUARD_NAMES.has(imported)) guardLocals.add(local)
      }
    }
  }

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const moduleText = stmt.moduleSpecifier.text
      handleNamedBindings(stmt.importClause?.namedBindings, moduleText)
      // Review #7929: `import cp from 'child_process'` (a DEFAULT import, not
      // `import * as cp` — a different importClause shape) resolves to the
      // whole child_process module object under Node's CJS/ESM interop, so
      // `cp.spawn(...)` is exactly as live a sink as the namespace-import
      // form. Only the clause's default `name`, never `namedBindings`, so
      // this was invisible to handleNamedBindings above. #7935: `import
      // ptyMod from 'node-pty'` resolves the same way.
      if (fromSpawnSource(moduleText) && stmt.importClause?.name && !stmt.importClause.isTypeOnly) {
        spawnNamespaces.add(stmt.importClause.name.text)
      }
    }
  }

  // Dynamic `const { execFileSync } = await import('child_process')`, and
  // (review #7929) the CJS-shaped `const { execFile } = require('child_process')`
  // — this repo is ESM-only by convention (CLAUDE.md), but the lint's job is
  // to gate what the parser can see, not what the style guide permits; a
  // `require()` slipping past code review must still be gated, not silently
  // invisible to the one check that would have caught its argv. #7935:
  // `const { spawn } = await import('node-pty')` is the same shape.
  forEachDescendant(sourceFile, (node) => {
    if (!ts.isVariableDeclaration(node) || !node.initializer || !node.name) return
    if (!ts.isObjectBindingPattern(node.name)) return
    let call = node.initializer
    if (ts.isAwaitExpression(call)) call = call.expression
    const isDynamicImport = ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword
    const isRequire = ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === 'require'
    if (!isDynamicImport && !isRequire) return
    const arg = call.arguments[0]
    if (!arg || !ts.isStringLiteral(arg) || !fromSpawnSource(arg.text)) return
    for (const el of node.name.elements) {
      if (!ts.isIdentifier(el.propertyName ?? el.name) || !ts.isIdentifier(el.name)) continue
      const imported = (el.propertyName ?? el.name).text
      const local = el.name.text
      if (SPAWN_APIS.has(imported)) spawnApiLocals.set(local, imported)
    }
  })

  // #7935: node-pty is accessed as a NAMESPACE (`ptyMod.spawn(...)`), not
  // destructured, in both real call sites this repo has today
  // (claude-tui-session.js's `_spawnPty`, user-shell-session.js's `start`).
  // `const ptyMod = await import('node-pty')` binds it directly; the
  // DOMINANT shape here is a later REASSIGNMENT of an already-`let`-declared
  // binding inside a try/catch (so a rejected import can be handled without
  // an uncaught throw) — a plain assignment EXPRESSION, not a
  // VariableDeclaration with the import as its own initializer, which is a
  // different AST shape the destructure handling above does not reach.
  // Scoped to node-pty only (not child_process): this repo has no
  // analogous child_process usage today, and widening namespace-reassignment
  // tracking there is out of scope for this fix.
  const isPtyDynamicImportCall = (expr) => {
    let call = expr
    if (ts.isAwaitExpression(call)) call = call.expression
    if (!ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword) return false
    const arg = call.arguments[0]
    return !!arg && ts.isStringLiteral(arg) && PTY_MODULE_SOURCES.has(arg.text)
  }
  forEachDescendant(sourceFile, (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      if (isPtyDynamicImportCall(node.initializer)) spawnNamespaces.add(node.name.text)
      return
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      if (isPtyDynamicImportCall(node.right)) spawnNamespaces.add(node.left.text)
    }
  })

  // Review #7929: a local variable bound (directly, or behind a `||`/`??`
  // test-injection fallback) to an already-tracked spawn API is exactly as
  // live a sink under its own name — this is the `const exec = opts._exec ||
  // execFileSync` shape used throughout service.js. Only ONE hop is resolved
  // (matching the existing one-hop guard-wrapper convention below): a chain
  // of aliases three deep is not a pattern seen in this codebase and adding
  // unbounded alias-chasing risks over-matching an unrelated same-named local
  // in some other function.
  forEachDescendant(sourceFile, (node) => {
    if (!ts.isVariableDeclaration(node) || !node.initializer || !ts.isIdentifier(node.name)) return
    const local = node.name.text
    if (spawnApiLocals.has(local)) return
    let rhs = node.initializer
    if (ts.isBinaryExpression(rhs) &&
      (rhs.operatorToken.kind === ts.SyntaxKind.BarBarToken || rhs.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      rhs = rhs.right
    }
    if (ts.isIdentifier(rhs) && spawnApiLocals.has(rhs.text)) {
      spawnApiLocals.set(local, spawnApiLocals.get(rhs.text))
    }
  })

  return { spawnApiLocals, spawnNamespaces, guardLocals }
}

// ─── Module-scope constant resolution ──────────────────────────────────────

function collectModuleConstants(sourceFile) {
  const map = new Map()
  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) continue
    const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
    if (!isConst) continue
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) map.set(decl.name.text, decl.initializer)
    }
  }
  return map
}

function isConstantExpr(node, moduleConstants, depth = 0) {
  if (depth > 6) return false
  if (ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return true
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword) return true
  if (ts.isNoSubstitutionTemplateLiteral(node)) return true
  if (ts.isParenthesizedExpression(node)) return isConstantExpr(node.expression, moduleConstants, depth + 1)
  if (ts.isIdentifier(node)) {
    const init = moduleConstants.get(node.text)
    if (!init) return false
    return isConstantExpr(init, moduleConstants, depth + 1)
  }
  return false
}

// ─── Shape 3: fused, non-dash-leading token ────────────────────────────────

/**
 * Concatenate the LEADING literal segments of a left-associated `+`-chain (in
 * source order), stopping at the first non-literal operand. `('--flag' +
 * '=') + value` and `'--flag=' + value` must produce the same prefix, so this
 * flattens the whole chain rather than only inspecting `node.left`.
 */
function leadingFixedPrefix(node) {
  const flat = []
  const flatten = (n) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      flatten(n.left)
      flatten(n.right)
    } else {
      flat.push(n)
    }
  }
  flatten(node)
  let prefix = ''
  for (const part of flat) {
    if (ts.isStringLiteral(part) || ts.isNoSubstitutionTemplateLiteral(part)) prefix += part.text
    else break
  }
  return prefix
}

/**
 * Shape 3 is safe because the flag/key NAME is completely fixed and
 * DELIMITED — a target CLI's parser matches the flag by the characters up to
 * and including `=`, and an argv array element is never re-tokenised (no
 * shell, one element per string), so nothing after that `=` can be read as a
 * different flag no matter what the interpolated value contains. The
 * fixed-and-delimited part is what makes it safe, not whether it happens to
 * start with `-` — case 3's own examples (`--prompt=`, `--model=`) do.
 *
 * A prefix that does NOT end in `=` (a bare `-${value}`, say) does not have
 * this property: everything after the dash would be attacker-controlled with
 * no delimiter, which is exactly the shape a getopt-style parser can read as
 * more flag characters. That case is not shape 3 — it needs shape 1 or 2.
 */
function isFusedSafeToken(node) {
  if (ts.isTemplateExpression(node)) return node.head.text.endsWith('=')
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return leadingFixedPrefix(node).endsWith('=')
  }
  return false
}

/** Non-constant sub-expressions embedded in a template/`+`-concat that is NOT shape 3. */
function decomposeDynamicParts(node) {
  if (ts.isTemplateExpression(node)) return node.templateSpans.map((s) => s.expression)
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const parts = []
    const walk = (n) => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        walk(n.left)
        walk(n.right)
      } else if (!ts.isStringLiteral(n) && !ts.isNoSubstitutionTemplateLiteral(n)) {
        parts.push(n)
      }
    }
    walk(node)
    return parts
  }
  return [node]
}

// ─── Shape 1: guard call, direct or one-hop wrapper ────────────────────────

/**
 * Every guarded path key, keyed by the SCOPE (enclosing function node, or
 * `null` for module scope) it was proven safe in: a direct
 * `assertSafeArgvValue(x, ...)` / `isSafeArgvValue(x)` call, or a call to a
 * locally-defined wrapper whose own body calls one of those guards on its
 * first parameter.
 *
 * Scoped, not file-wide (review #7929, a real Copilot finding on this PR):
 * the original implementation collected every guarded path key into one
 * flat, file-wide Set, so a guard call inside an unrelated — even entirely
 * DEAD — function protected a same-named variable ANYWHERE else in the same
 * file. Confirmed as a live false-negative: a fixture with a never-called
 * `function deadCode(value) { assertSafeArgvValue(value, 'value') }`
 * silenced a genuinely unguarded `execFile(..., [..., value])` in a totally
 * unrelated `run(value)` function, purely because both parameters happened
 * to share the name `value`. `isGuardedAtScope` below walks from a sink's own
 * scope up through its ENCLOSING scopes only (never a sibling/unrelated
 * function) — module scope and every ancestor function legitimately guard a
 * nested closure's use of the same binding; nothing else does.
 *
 * @returns {Map<import('typescript').Node|null, Set<string>>}
 */
function collectGuardedPathKeysByScope(sourceFile, guardLocals) {
  const byScope = new Map()
  const addTo = (scopeNode, key) => {
    if (!byScope.has(scopeNode)) byScope.set(scopeNode, new Set())
    byScope.get(scopeNode).add(key)
  }

  const wrapperNames = new Set()
  if (guardLocals.size) {
    forEachDescendant(sourceFile, (node) => {
      if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return
      if (!guardLocals.has(node.expression.text)) return
      const key = node.arguments[0] && pathKeyOf(node.arguments[0])
      if (key !== null && key !== undefined) addTo(enclosingFunction(node), key)
    })

    forEachDescendant(sourceFile, (fn) => {
      if (!isFunctionLike(fn)) return
      const name = functionName(fn)
      if (!name) return
      const params = fn.parameters
      if (!params.length || !ts.isIdentifier(params[0].name)) return
      const paramName = params[0].name.text
      if (!fn.body) return
      let calls = false
      forEachChildSkipFunctions(fn.body, (node) => {
        if (calls || !ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return
        if (!guardLocals.has(node.expression.text)) return
        const arg = node.arguments[0]
        if (arg && ts.isIdentifier(arg) && arg.text === paramName) calls = true
      })
      if (calls) wrapperNames.add(name)
    })
  }

  // A wrapper's own guard call establishes that CALLING the wrapper with
  // value X guards X — scoped the same way, at the CALL site's own scope
  // (not the wrapper definition's scope), since that is where the caller's
  // dominance actually runs.
  if (wrapperNames.size) {
    forEachDescendant(sourceFile, (node) => {
      if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return
      if (!wrapperNames.has(node.expression.text)) return
      const key = node.arguments[0] && pathKeyOf(node.arguments[0])
      if (key !== null && key !== undefined) addTo(enclosingFunction(node), key)
    })
  }

  return byScope
}

/**
 * Is `pathKey` guarded in `scopeFn` (the sink's own enclosing function, or
 * `null` for module scope) or in any scope LEXICALLY ENCLOSING it? Walks
 * outward — own scope, then parent function, then parent's parent, … up to
 * and including module scope — and stops at the first match. Never looks at
 * a sibling or unrelated function, which is exactly the gap this replaces.
 */
function isGuardedAtScope(pathKey, scopeFn, byScope) {
  let cur = scopeFn
  for (;;) {
    const set = byScope.get(cur)
    if (set && set.has(pathKey)) return true
    if (cur === null) return false
    cur = enclosingFunction(cur)
  }
}

function isShape1Guarded(node, scopeFn, byScope) {
  const key = pathKeyOf(node)
  return key !== null && isGuardedAtScope(key, scopeFn, byScope)
}

// ─── Array / push resolution ────────────────────────────────────────────────

function isSpreadyArrayLiteral(arr) {
  return arr.elements.some((e) => ts.isSpreadElement(e))
}

/**
 * Resolve an identifier's array value within `scopeFn` (or the module, if
 * scopeFn is null): a `const name = <ArrayLiteral | Conditional-of-two-
 * ArrayLiterals>` plus any `name.push(...)` calls that follow it in source
 * order, within the same function (not crossing into a nested one).
 *
 * @returns {Array<Array<import('typescript').Expression>>|null} one element
 *   array per reachable branch, or null if unresolvable (opaque).
 */
function resolveIdentifierArrayBranches(name, scopeFn, sourceFile) {
  let declInit = null
  let declPos = -1
  const visitDecl = (node) => {
    if (declInit) return
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      declInit = node.initializer
      declPos = node.pos
    }
  }
  if (scopeFn) {
    forEachChildSkipFunctions(scopeFn.body ?? scopeFn, visitDecl)
  } else {
    for (const stmt of sourceFile.statements) {
      visitDecl(stmt)
      forEachChildSkipFunctions(stmt, visitDecl)
    }
  }

  if (!declInit) return null

  let branchInits
  if (ts.isArrayLiteralExpression(declInit)) {
    if (isSpreadyArrayLiteral(declInit)) return null
    branchInits = [[...declInit.elements]]
  } else if (ts.isConditionalExpression(declInit)) {
    const a = declInit.whenTrue
    const b = declInit.whenFalse
    if (!ts.isArrayLiteralExpression(a) || !ts.isArrayLiteralExpression(b)) return null
    if (isSpreadyArrayLiteral(a) || isSpreadyArrayLiteral(b)) return null
    branchInits = [[...a.elements], [...b.elements]]
  } else {
    return null
  }

  const pushed = []
  let opaquePush = false
  const visitPush = (node) => {
    if (opaquePush) return
    if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) return
    const call = node.expression
    if (!ts.isPropertyAccessExpression(call.expression)) return
    if (!ts.isIdentifier(call.expression.expression) || call.expression.expression.text !== name) return
    if (call.expression.name.text !== 'push') return
    if (call.pos <= declPos) return
    if (call.arguments.some((a) => ts.isSpreadElement(a))) { opaquePush = true; return }
    pushed.push(...call.arguments)
  }
  if (scopeFn) {
    forEachChildSkipFunctions(scopeFn.body ?? scopeFn, visitPush)
  } else {
    for (const stmt of sourceFile.statements) {
      visitPush(stmt)
      forEachChildSkipFunctions(stmt, visitPush)
    }
  }
  if (opaquePush) return null

  return branchInits.map((elems) => [...elems, ...pushed])
}

/** @returns {Array<Array<import('typescript').Expression>>|null} */
function resolveArgvBranches(argExpr, scopeFn, sourceFile) {
  if (ts.isArrayLiteralExpression(argExpr)) {
    if (isSpreadyArrayLiteral(argExpr)) return null
    return [[...argExpr.elements]]
  }
  if (ts.isIdentifier(argExpr)) {
    return resolveIdentifierArrayBranches(argExpr.text, scopeFn, sourceFile)
  }
  return null
}

/** Find `const <name> = <init>` within scopeFn (or module scope), not crossing into a nested function. */
function findLocalConstInit(name, scopeFn, sourceFile) {
  let init = null
  const visit = (node) => {
    if (init) return
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      init = node.initializer
    }
  }
  if (scopeFn) {
    forEachChildSkipFunctions(scopeFn.body ?? scopeFn, visit)
  } else {
    for (const stmt of sourceFile.statements) {
      visit(stmt)
      forEachChildSkipFunctions(stmt, visit)
    }
  }
  return init
}

function calleeMatchesBuildArgsName(callee) {
  if (ts.isIdentifier(callee)) return BUILD_ARGS_NAME.test(callee.text)
  if (ts.isPropertyAccessExpression(callee)) return BUILD_ARGS_NAME.test(callee.name.text)
  return false
}

// `prepareSpawn(command, args, ...)` (utils/win-spawn.js) re-escapes each argv
// element for a Windows `.cmd`/`.bat` shim's cmd.exe relay. It does not
// reorder, drop, or reinterpret elements — each input element maps 1:1 to an
// output element, just quote/escape-wrapped — so tracing an argv sink THROUGH
// it does not weaken the audit; it just means the real construction to look
// at is prepareSpawn's own second argument, not `<result>.args`.
const ARGV_PASSTHROUGH_WRAPPERS = new Set(['prepareSpawn'])

/**
 * Is `argExpr` (the args argument at a spawn-like call site) delegated to a
 * `_buildArgs` / `build*Args`-shaped function that this lint audits
 * separately, at that function's OWN definition (pass 2 below)? This is the
 * dominant shape in this codebase: a provider subclass overrides
 * `_buildArgs(text)` to build the array, and the base class spawns it (often
 * through the `prepareSpawn` wrapper above) — two different functions, and
 * frequently two different files/classes via virtual dispatch that a
 * per-call-site analysis cannot trace. Recognising the CONTRACT NAME instead
 * of tracing the dispatch is what makes this tractable; both sides of it
 * (this call, and the function it defers to) are still checked.
 */
function resolvesToAuditedBuildArgs(argExpr, scopeFn, sourceFile, depth = 0) {
  if (depth > 3) return false
  if (ts.isCallExpression(argExpr) && calleeMatchesBuildArgsName(argExpr.expression)) return true
  if (ts.isIdentifier(argExpr)) {
    const init = findLocalConstInit(argExpr.text, scopeFn, sourceFile)
    return !!init && ts.isCallExpression(init) && calleeMatchesBuildArgsName(init.expression)
  }
  if (ts.isPropertyAccessExpression(argExpr) && ts.isIdentifier(argExpr.expression)) {
    const init = findLocalConstInit(argExpr.expression.text, scopeFn, sourceFile)
    if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression)) return false
    if (!ARGV_PASSTHROUGH_WRAPPERS.has(init.expression.text)) return false
    const inner = init.arguments[1]
    return !!inner && resolvesToAuditedBuildArgs(inner, scopeFn, sourceFile, depth + 1)
  }
  return false
}

// ─── Finding evaluation ─────────────────────────────────────────────────────

/**
 * @param {import('typescript').Expression} elem
 * @param {Array<import('typescript').Expression>} branchElements
 * @param {number} index
 * @param {import('typescript').Node|null} scopeFn - the SINK's own enclosing
 *   function (or null for module scope) — shape-1 guard lookups only look at
 *   this scope and its lexical ancestors, never a sibling/unrelated function.
 * @param {Map<import('typescript').Node|null, Set<string>>} guardedByScope
 * @param {Map<string,import('typescript').Expression>} moduleConstants
 * @returns {boolean}
 */
function isGuardedElement(elem, branchElements, index, scopeFn, guardedByScope, moduleConstants) {
  if (isFusedSafeToken(elem)) return true
  for (let j = 0; j < index; j++) {
    const prior = branchElements[j]
    if (ts.isStringLiteral(prior) && prior.text === '--') return true
  }
  if (ts.isTemplateExpression(elem) || (ts.isBinaryExpression(elem) && elem.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
    const parts = decomposeDynamicParts(elem)
    return parts.every((p) => isConstantExpr(p, moduleConstants) || isShape1Guarded(p, scopeFn, guardedByScope))
  }
  return isShape1Guarded(elem, scopeFn, guardedByScope)
}

function isIgnoreMarkerAbove(node, sourceFile, rawLines) {
  const line = lineOf(node, sourceFile)
  const above = rawLines[line - 2] // line is 1-based; line-2 is the 0-based index of the line above
  if (above === undefined) return false
  return new RegExp(`^\\s*(?://|\\*)\\s*${IGNORE_MARKER}:\\s*\\S`).test(above)
}

/**
 * catalogueKey for an ELEMENT-level finding (#7936).
 *
 * Before this, an element's catalogueKey was ONLY its own normalised source
 * text — e.g. a bare parameter named `value` produced the catalogueKey
 * `"value"` no matter which function, which call, or which argv position it
 * came from. Two unrelated sinks in the same file that both happen to flag
 * an identically-named element therefore produced the IDENTICAL key, so a
 * catalogue entry audited for one silently covered the other too — the
 * entry's author never saw the second site, and the lint could not have told
 * them it existed. Confirmed real (not hypothetical) while fixing #7929: new
 * `AUDITED_SINKS` entries needed for service.js's aliased-local-variable
 * findings had to rely on the coarse `match: 'domain'`-style substring
 * because there was no more specific text available to match against.
 *
 * The fix appends distinguishing call-site context — the enclosing function
 * (or `<module>` at module scope), the sink's own callee label, a per-
 * (function, callee) call-site ORDINAL, and the element's position within
 * its resolved argv array — AFTER the unchanged element text, never
 * replacing or reordering it. That is what keeps every existing catalogue
 * entry's `match` (written against the old bare-text key) still finding its
 * real finding: the OLD substring is still a literal substring of the NEW,
 * longer key, at the same position, so `.includes()` matches exactly as
 * before. What changes is that an author can NOW also write a match
 * specific enough to include that suffix, which makes the two previously-
 * identical keys for the two sinks above genuinely different — the aliasing
 * bug was that no such text existed to write, not that authors always wrote
 * unspecific matches.
 *
 * The call-site ORDINAL (review: without it, two DIFFERENT calls to the
 * same callee within the SAME function — e.g. two `execFile(...)` calls in
 * one function, each flagging an identically-named element at the same argv
 * position — still produced identical keys; a catalogue entry scoped to the
 * first call's key silently covered the second call too, the exact #7936
 * bug one level down. Confirmed via `runBoth(value) { execFile(bin, ['diff',
 * value]); execFile(bin, ['log', value]) }`: both `value` elements sit at
 * argv index 1 in the same function calling the same callee, so function +
 * callee + index alone still collide). It counts encountered call sites for
 * a given (function, callee) pair in source order, reset per file — it only
 * changes when a spawn-like call to that SAME callee is added, removed, or
 * reordered ahead of this one within the SAME function, not on an unrelated
 * edit anywhere else in the file, matching the "not a line number" rationale
 * below for the same reason the argv index already does.
 *
 * Deliberately NOT a line number (`docs/false-safety-guards.md`'s "roster
 * checked in only one direction" catalogue, and the doc comment on
 * `AUDITED_SINKS` itself): a function name / callee / call ordinal / argv
 * position only changes when the FLAGGED SITE's own shape changes, not on
 * every unrelated edit elsewhere in the file.
 *
 * #8112: this function used to return ONE combined string (`text + " [[" +
 * site + "]]"`), matched against a catalogue entry with `.includes()` — a
 * BARE SUBSTRING check. That let any WIDER expression containing an attested
 * one pass as though it WERE the attested value (`this._image` attested
 * `this._image || this._userSuppliedImageOverride` by pure textual
 * containment — see `catalogueEntryMatchesFinding` below). The text and site
 * are now kept as SEPARATE finding fields (`matchText`, `site`) precisely so
 * the text half can be compared for EXACT equality while the site half keeps
 * the prefix-scoping this function's doc comment above describes — the two
 * need different comparison rules, which a single concatenated string could
 * not express safely.
 */
function elementSite(index, scopeFn, calleeLabel, callOrdinal = 0) {
  return `${functionName(scopeFn) ?? '<module>'}#${calleeLabel}#${callOrdinal}#${index}`
}

/**
 * @typedef {{ file: string, line: number, text: string, matchText: string, site: string|null }} Finding
 */

function analyzeFile(filePath, keyRoot) {
  const source = readFileSync(filePath, 'utf8')
  const rawLines = source.split('\n')
  let sourceFile
  try {
    sourceFile = parseFile(source, filePath)
  } catch (err) {
    usageError(`cannot parse ${filePath}: ${err.message}`)
  }
  const rel = relative(keyRoot, filePath).split(pathSep).join('/')

  const { spawnApiLocals, spawnNamespaces, guardLocals } = collectImports(sourceFile)
  const moduleConstants = collectModuleConstants(sourceFile)
  const guardedByScope = collectGuardedPathKeysByScope(sourceFile, guardLocals)

  const findings = []
  let sinksScanned = 0
  // Review (#7936 follow-through): per-(function, callee) call-site ordinal,
  // counted in source-traversal order and reset for every file. Distinguishes
  // two separate calls to the same callee within the same function — see the
  // elementSite doc comment above for why function+callee+argv-index alone
  // still collides in that case.
  const callSiteOrdinals = new Map()

  const evaluateBranches = (branches, siteNode, calleeLabel, scopeFn) => {
    const siteKey = `${functionName(scopeFn) ?? '<module>'}#${calleeLabel}`
    const callOrdinal = callSiteOrdinals.get(siteKey) ?? 0
    callSiteOrdinals.set(siteKey, callOrdinal + 1)
    if (branches === null) {
      sinksScanned++
      const line = lineOf(siteNode, sourceFile)
      if (isIgnoreMarkerAbove(siteNode, sourceFile, rawLines)) return
      findings.push({
        file: rel,
        line,
        text: `${calleeLabel}(...) — argv could not be statically resolved (not an array literal, a local push-built array, or a two-branch ternary of either)`,
        // Opaque (whole-call) findings carry no call-site suffix — the call
        // EXPRESSION ITSELF is the thing a catalogue entry must name exactly
        // (#8112) — so `site` is null, never a string.
        matchText: normText(siteNode, source).slice(0, 200),
        site: null,
      })
      return
    }
    for (const elements of branches) {
      elements.forEach((elem, idx) => {
        if (isConstantExpr(elem, moduleConstants)) return
        sinksScanned++
        if (isGuardedElement(elem, elements, idx, scopeFn, guardedByScope, moduleConstants)) return
        if (isIgnoreMarkerAbove(elem, sourceFile, rawLines)) return
        findings.push({
          file: rel,
          line: lineOf(elem, sourceFile),
          text: `${calleeLabel}(...) argv element \`${normText(elem, source)}\` is not provably constant and is not gated`,
          matchText: normText(elem, source).slice(0, 200),
          site: elementSite(idx, scopeFn, calleeLabel, callOrdinal),
        })
      })
    }
  }

  // 1. Literal spawn-API call sites.
  forEachDescendant(sourceFile, (node) => {
    if (!ts.isCallExpression(node)) return
    let api = null
    if (ts.isIdentifier(node.expression) && spawnApiLocals.has(node.expression.text)) {
      api = spawnApiLocals.get(node.expression.text)
    } else if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) &&
      spawnNamespaces.has(node.expression.expression.text) && SPAWN_APIS.has(node.expression.name.text)) {
      api = node.expression.name.text
    }
    if (!api) return
    const argsArg = node.arguments[1]
    if (!argsArg) return // called with no argv array — nothing to check
    const scopeFn = enclosingFunction(node)
    if (resolvesToAuditedBuildArgs(argsArg, scopeFn, sourceFile)) return // audited at its own definition (pass 2)
    const branches = resolveArgvBranches(argsArg, scopeFn, sourceFile)
    evaluateBranches(branches, node, api, scopeFn)
  })

  // 2. `_buildArgs` / `build*Args`-shaped functions: inspect their return value.
  forEachDescendant(sourceFile, (fn) => {
    if (!isFunctionLike(fn)) return
    const name = functionName(fn)
    if (!name || !BUILD_ARGS_NAME.test(name)) return
    if (!fn.body || !ts.isBlock(fn.body)) return
    for (const stmt of fn.body.statements) {
      if (!ts.isReturnStatement(stmt) || !stmt.expression) continue
      const branches = resolveArgvBranches(stmt.expression, fn, sourceFile)
      evaluateBranches(branches, stmt, `${name} (return)`, fn)
    }
  })

  return { findings, sinksScanned }
}

// ─── Catalogue matching (#8112) ─────────────────────────────────────────────

// The delimiter a catalogue entry's `match` uses to glue an optional site
// suffix onto its text (see `elementSite` above and
// `catalogueEntryMatchesFinding` below). Kept as named constants because
// both sides — how an author writes a site-scoped `match`, and how this file
// parses one — must agree on it byte-for-byte.
const SITE_OPEN = ' [['
const SITE_CLOSE = ']]'
// The delimiter BETWEEN FIELDS inside a site string itself (`elementSite`:
// `${functionName}#${calleeLabel}#${callOrdinal}#${index}`) — distinct from
// SITE_OPEN/SITE_CLOSE, which delimit the site suffix from the text half.
// #8126: this is what an unterminated site PREFIX must be followed by (or
// end-of-string) to be accepted — see catalogueEntryMatchesFinding.
const SITE_FIELD_DELIM = '#'

/**
 * Collapse insignificant whitespace exactly like `normText` does, so a
 * catalogue entry's `match` can be wrapped/re-indented in the source file
 * without going stale — this is EXPRESSION equality, not byte-for-byte
 * source equality.
 *
 * Deliberately does NOT strip anything else — reviewed and pinned by test
 * (`lint-argv-sinks.test.js`'s "normalizeMatchText's exact boundary" describe,
 * #8126 review): a wrapping `(...)` and a trailing `,` are both left alone.
 * `(this._image)` is a DIFFERENT text from `this._image`, even though the
 * two are semantically identical JS (parens are pure grouping) — an author
 * must write `match` with the exact parenthesization/comma the flagged
 * source has, the same as any other character. This is a deliberate,
 * narrower promise than "AST equality": stripping either would let two
 * textually-different real findings collapse onto the same normalised
 * string, which is the #8112/#8126 hazard one level down — a normalisation
 * step is exactly as dangerous as the comparison it feeds if it can equate
 * two things that were not attested to be the same.
 */
function normalizeMatchText(text) {
  return text.trim().replace(/\s+/g, ' ')
}

/**
 * Does catalogue entry `c` attest finding `f`? (#8112)
 *
 * Before this, a finding's combined `text + site` key was checked against
 * `c.match` with a bare `.includes()` — so any WIDER expression that merely
 * CONTAINED an attested one passed as though it WERE the attested value:
 * `match: 'this._image'` silently attested `this._image || this
 * ._userSuppliedImageOverride`, a template literal interpolating an
 * attacker value around `this._image`, and `attacker + this._image`, none
 * of which the entry's author ever saw or reasoned about. This is
 * `docs/false-safety-guards.md`'s "a substring match standing in for a
 * token match" class (`#7290`, `#7291`) — the fix is the same shape as
 * every other entry in that catalogue: replace the substring test with an
 * EQUALITY test on the whole thing that must be attested.
 *
 * `c.match` is one of two shapes:
 *
 *   1. Bare text, no site suffix — must equal `f.matchText` EXACTLY (modulo
 *      the whitespace normalisation above). This still legitimately spans
 *      EVERY call site in the file whose flagged expression is that exact
 *      text — six keychain.js sites share `match: 'service'` — which is the
 *      catalogue's own documented "family" case
 *      (`AUDITED_SINKS`'s doc comment in utils/argv-safety.js). That
 *      remains safe under exact matching because it requires the SAME
 *      literal expression, verbatim, not merely a shared substring: `service`
 *      matches `service`, never `service || attacker`.
 *   2. Text followed by a site suffix — ` [[<site>]]` (fully closed) or the
 *      unterminated ` [[<site-prefix>` shorthand (see `elementSite` and the
 *      `AUDITED_SINKS.match` doc comment for the site's shape). Same
 *      whole-text equality on the text half, AND `f` must be an
 *      element-level finding (`f.site !== null` — an opaque/whole-call
 *      finding has no site to scope against) whose site starts with the
 *      entry's site fragment.
 *
 *      Prefix-matching the SITE half (but never the text half) is
 *      deliberate and not a re-opening of the same hole: the site is
 *      entirely lint-derived call-site metadata — enclosing function name,
 *      sink callee, a same-callee call ordinal, the element's argv index —
 *      that the flagged EXPRESSION's own content never influences. A
 *      catalogue author cannot smuggle a wider *value* through a site
 *      prefix; at most they narrow (or fail to narrow) which of several
 *      textually-IDENTICAL call sites one entry covers, which is exactly
 *      what the #7936 call-site-ordinal fix this scoping is built on top of
 *      was for. **This property only holds because the prefix match below
 *      requires a FIELD BOUNDARY** (`#8126`): the site's own fields are
 *      `#`-joined (`elementSite`), so an unterminated prefix is accepted
 *      only when it equals the whole site, or the very next character in
 *      the real site is `SITE_FIELD_DELIM` (`#`). A bare `f.site.startsWith
 *      (sitePrefix)` with no boundary check — this function's own shape
 *      before `#8126` — does NOT have this property: `SPAWN_APIS` contains
 *      two literal-prefix pairs (`execFile`/`execFileSync`,
 *      `spawn`/`spawnSync`), so an entry pinned to `fn#execFile` (the
 *      documented callee-only shorthand, no ordinal/index) also matched a
 *      completely different `fn#execFileSync#0#N` site sharing the same
 *      flagged TEXT but a different callee and a different real value —
 *      found reviewing this PR, reproduced directly against the real lint,
 *      filed and fixed as `#8126`. The same missing-boundary root cause
 *      applied to a partial ordinal/index too: `fn#callee#1` (unterminated)
 *      is a string-prefix of `fn#callee#10#0`, so it would have falsely
 *      matched the 11th call to that (function, callee) pair as well.
 *
 * One caveat worth stating rather than silently accepting: if a flagged
 * expression's own source text happens to contain the literal substring
 * `" [["`, the FIRST such occurrence is what this function treats as the
 * site delimiter, which could misparse a hand-written `match` for that
 * expression. No real catalogue entry needs this today (verified against
 * the live tree), and no argv expression in this codebase's style
 * legitimately contains a double-bracket sequence — noted so a future
 * false-negative here isn't mysterious.
 */
function catalogueEntryMatchesFinding(c, f) {
  const openIdx = c.match.indexOf(SITE_OPEN)
  const matchText = normalizeMatchText(openIdx === -1 ? c.match : c.match.slice(0, openIdx))
  if (matchText !== normalizeMatchText(f.matchText)) return false
  if (openIdx === -1) return true
  if (f.site === null) return false
  let sitePrefix = c.match.slice(openIdx + SITE_OPEN.length)
  if (sitePrefix.endsWith(SITE_CLOSE)) sitePrefix = sitePrefix.slice(0, -SITE_CLOSE.length)
  if (f.site === sitePrefix) return true
  // #8126: an unterminated prefix may only end at a FIELD BOUNDARY — the
  // character immediately after it in the real site must be the fields'
  // own delimiter, never a bare string continuation (`execFile` extending
  // into `execFileSync`, `1` extending into `10`).
  return f.site.startsWith(sitePrefix) && f.site[sitePrefix.length] === SITE_FIELD_DELIM
}

// ─── Catalogue ──────────────────────────────────────────────────────────────

async function loadCatalogue(path) {
  let mod
  try {
    const url = pathToFileURL(resolve(path))
    url.search = `t=${Date.now()}`
    mod = await import(url.href)
  } catch (err) {
    usageError(`cannot load catalogue module ${path}: ${err.message}`)
  }
  const list = mod.AUDITED_SINKS
  if (!Array.isArray(list)) usageError(`${path} does not export an AUDITED_SINKS array`)
  for (const [i, entry] of list.entries()) {
    if (typeof entry?.file !== 'string' || typeof entry?.match !== 'string' || typeof entry?.reason !== 'string' || !entry.reason.trim()) {
      usageError(`AUDITED_SINKS[${i}] must be { file, match, reason } with a non-empty reason`)
    }
  }
  return list
}

// ─── Main ───────────────────────────────────────────────────────────────────

const args = parseArgs(process.argv.slice(2))
const usingDefaultSrcDirs = args.srcDirs.length === 0
const srcDirs = (usingDefaultSrcDirs ? [DEFAULT_SRC_DIR] : args.srcDirs).map((d) => resolve(d))
for (const dir of srcDirs) {
  if (!existsSync(dir)) usageError(`--src-dir does not exist: ${dir}`)
}
const catalogue = await loadCatalogue(args.catalogue ?? DEFAULT_CATALOGUE)

const keyRoot = srcDirs[0]
const allFindings = []
let scanned = 0
let totalSinks = 0

for (const srcDir of srcDirs) {
  const files = usingDefaultSrcDirs ? listFilesByGit(srcDir) : listFilesByWalk(srcDir)
  for (const file of files) {
    scanned++
    const { findings, sinksScanned } = analyzeFile(file, keyRoot)
    totalSinks += sinksScanned
    allFindings.push(...findings)
  }
}

// "Scanned zero files" and "scanned N clean files" must never be the same
// observable outcome (docs/false-safety-guards.md).
if (scanned === 0) {
  usageError(`scanned 0 files under ${srcDirs.join(', ')} — refusing to report a clean tree`)
}
if (args.minFiles !== null && scanned < args.minFiles) {
  usageError(`scanned only ${scanned} file(s), expected at least ${args.minFiles}. Either the walk broke or --min-files is stale.`)
}

// Direction 1: every real finding is catalogued (or fails).
const usedCatalogueIdx = new Set()
const uncatalogued = []
for (const f of allFindings) {
  const idx = catalogue.findIndex((c) => c.file === f.file && catalogueEntryMatchesFinding(c, f))
  if (idx === -1) {
    uncatalogued.push(f)
  } else {
    usedCatalogueIdx.add(idx)
  }
}

// Direction 2: every catalogue entry still matches something real.
const staleCatalogue = catalogue.filter((_, i) => !usedCatalogueIdx.has(i))

for (const f of uncatalogued) {
  console.error(`${f.file}:${f.line}  ${f.text}`)
}
if (uncatalogued.length) {
  console.error('')
  console.error(`${uncatalogued.length} argv sink(s) are neither provably safe (assertSafeArgvValue / '--' terminator / fused flag token) nor catalogued.`)
  console.error('Guard the value, or add a { file, match, reason } entry to AUDITED_SINKS in utils/argv-safety.js.')
}
for (const c of staleCatalogue) {
  console.error(`AUDITED_SINKS: ${c.file} / ${JSON.stringify(c.match)} matches no current finding — remove the entry.`)
}

const failed = uncatalogued.length > 0 || staleCatalogue.length > 0
if (!failed) {
  console.log(`OK: ${scanned} file(s) scanned, ${totalSinks} argv element(s)/sink(s) checked, ${catalogue.length} catalogue entry(ies) all live.`)
}
process.exit(failed && !args.dryRun ? 1 : 0)
