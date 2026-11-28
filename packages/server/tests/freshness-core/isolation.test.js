/**
 * The reconciler opens no credential store, holds no secret and makes no
 * network call. Asserted three ways: the source it ships is scanned for
 * imports and names that would do any of those, a full run (ticks, takeover,
 * a failing adapter) is made with every network, process and file entry point
 * trapped, and the configuration carries no secret-shaped field. Each is
 * shown to fail on a mutant that does the forbidden thing.
 */

import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import tls from 'node:tls'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import dgram from 'node:dgram'
import childProcess from 'node:child_process'
import { parse as acornParse } from 'acorn'
import { FIXTURE_CAPS, MIN, REAL, SRC, T0, cleanupTmp, cleanupVariants, entry, fixtureAdapter, fixtureSession, loadVariant, rig, mustKill, xrig } from './helpers/harness.js'

afterEach(() => cleanupTmp())
process.on('exit', cleanupVariants)

const proves = (name, check, mutants = {}) =>
  describe(name, () => {
    it('holds on the real code', async () => {
      await check(REAL)
    })
    for (const [label, edits] of Object.entries(mutants)) it(`mutant "${label}" fails it`, () => mustKill(check, label, edits))
  })

const edit = (file, from, to) => ({ file, from, to })
const FRESHNESS_DIR = path.join(SRC, 'freshness')
const SOURCES_DIR = path.join(SRC, 'freshness-sources')
const FORBIDDEN_WORDS = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|keychain|keytar|libsecret|dpapi|credential|credentials|secret|password|passwd|apikey|api_key|homedir|process\.env)\b/i

/**
 * What a directory of shipped files may import. `dirs`: relative imports that resolve to a file directly inside
 * one of these are allowed; `files`: individual relative targets that are; `builtins` and `packages`: the only
 * bare specifiers allowed.
 */
const CORE_RULES = {
  dirs: [FRESHNESS_DIR],
  files: [path.join(SRC, 'declared-status.js')],
  builtins: new Set(['node:fs', 'node:os', 'node:path', 'node:crypto']),
  packages: new Set(['@chroxy/protocol']),
}
// The live transcript readers add the daemon's transcript locator and nothing else; no os, crypto or package.
const SOURCES_RULES = {
  dirs: [SOURCES_DIR, FRESHNESS_DIR],
  files: [path.join(SRC, 'transcript-sources.js')],
  builtins: new Set(['node:fs', 'node:path']),
  packages: new Set(),
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

/** The import specifiers the scanner sees in a source text (regexes over the comment-stripped text). */
export function importSpecifiers(text) {
  const code = stripComments(text)
  return [...code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g), ...code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g), ...code.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g), ...code.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
}

/** What a source text imports, and every forbidden name it uses. */
export function scanSource(file, text, rules = CORE_RULES) {
  const code = stripComments(text)
  const violations = []
  for (const spec of importSpecifiers(text)) {
    if (spec.startsWith('.')) {
      const target = path.resolve(path.dirname(file), spec)
      const inside = rules.dirs.includes(path.dirname(target)) || rules.files.includes(target)
      if (!inside) violations.push(`imports ${spec}`)
    } else if (!rules.packages.has(spec) && !rules.builtins.has(spec)) {
      violations.push(`imports ${spec}`)
    }
  }
  const word = FORBIDDEN_WORDS.exec(code)
  if (word) violations.push(`uses ${word[0]}`)
  return violations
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

function shippedFiles() {
  return scannedFiles(FRESHNESS_DIR)
}

proves(
  'static: nothing shipped under src/freshness imports a network, process or credential module or names one',
  () => {
    const files = shippedFiles()
    assert.ok(files.length >= 10, 'the scan covers the module')
    for (const f of files) assert.deepEqual(scanSource(f, fs.readFileSync(f, 'utf8')), [], path.basename(f))
  },
)

// The scanner itself, shown to fail on each forbidden thing added to a real file.
const INJECTED = {
  'a socket module': "import net from 'node:net'",
  'a dynamic http import': "const h = () => import('node:http')",
  'a package import': "import keytar from 'keytar'",
  'a child process require': "const cp = require('node:child_process')",
  'an import of the session manager': "import { SessionManager } from '../session-manager.js'",
  'an import of a credential store module': "import { read } from '../credential-store.js'",
  'a bare fetch': "const f = () => fetch('http://example.invalid')",
  'an env read': 'const e = process.env.X',
  'a websocket': 'const w = new WebSocket("ws://x")',
  'a home directory': 'const h = os.homedir()',
}
for (const [label, line] of Object.entries(INJECTED)) {
  proves(`static: the scan flags ${label}`, () => {
    const file = path.join(FRESHNESS_DIR, 'core.js')
    const text = fs.readFileSync(file, 'utf8') + '\n' + line + '\n'
    assert.notDeepEqual(scanSource(file, text), [])
  })
}

// ── the transcript readers: src/freshness-sources ───────────────────────
// They import the daemon's transcript locator, so they get their own allow-list: node:fs and node:path, files in
// src/freshness-sources and src/freshness, and the locator itself. The set of files is listed at run time.
const SOURCE_FILES = ['claude-transcript-adapter.js', 'codex-transcript-adapter.js', 'index.js']

function sourcesFiles() {
  return scannedFiles(SOURCES_DIR)
}

proves(
  'static: nothing shipped under src/freshness-sources imports a network, process, credential or daemon module (the locator aside) or names one',
  () => {
    const files = sourcesFiles()
    const names = files.map((f) => path.basename(f))
    for (const n of SOURCE_FILES) assert.ok(names.includes(n), `the listing contains ${n}`)
    for (const f of files) assert.deepEqual(scanSource(f, fs.readFileSync(f, 'utf8'), SOURCES_RULES), [], path.basename(f))
  },
)

const SOURCES_INJECTED = {
  'a socket module in the claude reader': ['claude-transcript-adapter.js', "import net from 'node:net'"],
  'a child process module in the claude reader': ['claude-transcript-adapter.js', "import cp from 'node:child_process'"],
  'a daemon module in the codex reader': ['codex-transcript-adapter.js', "import { WsServer } from '../ws-server.js'"],
  'a re-export of a daemon module from the index': ['index.js', "export * from '../ws-server.js'"],
  'a named re-export of a daemon module from the index': ['index.js', "export { WsServer } from '../ws-server.js'"],
  'a dynamic import of a daemon module': ['index.js', "const m = () => import('../session-manager.js')"],
  'os, which the core may use and the readers may not': ['index.js', "import os from 'node:os'"],
  'a package import': ['codex-transcript-adapter.js', "import keytar from 'keytar'"],
  'an env read': ['codex-transcript-adapter.js', 'const e = process.env.X'],
  'a bare fetch': ['claude-transcript-adapter.js', "const f = () => fetch('http://example.invalid')"],
}
for (const [label, [name, line]] of Object.entries(SOURCES_INJECTED)) {
  proves(`static: the freshness-sources scan flags ${label}`, () => {
    const file = path.join(SOURCES_DIR, name)
    const text = fs.readFileSync(file, 'utf8') + '\n' + line + '\n'
    assert.notDeepEqual(scanSource(file, text, SOURCES_RULES), [])
  })
}

proves('static: the freshness-sources allow-list is not the core allow-list (the core may use os; a daemon module is flagged for both)', () => {
  const file = path.join(SOURCES_DIR, 'index.js')
  assert.deepEqual(scanSource(file, "import os from 'node:os'\n", CORE_RULES), [])
  assert.notDeepEqual(scanSource(file, "import os from 'node:os'\n", SOURCES_RULES), [])
  assert.deepEqual(scanSource(file, "import { x } from '../transcript-sources.js'\n", SOURCES_RULES), [])
  assert.notDeepEqual(scanSource(file, "import { x } from '../transcript-sources.js'\n", CORE_RULES), [])
})

// The listing itself, shown to fail on what it would otherwise skip.
proves('static: a scanned directory holds only regular .js files, and the listing says so loudly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freshness-scan-listing-'))
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), '')
    assert.deepEqual(scannedFiles(dir).map((f) => path.basename(f)), ['a.js'])
    fs.writeFileSync(path.join(dir, 'x.mjs'), '')
    assert.throws(() => scannedFiles(dir), (e) => e instanceof assert.AssertionError && /x\.mjs/.test(e.message))
    fs.rmSync(path.join(dir, 'x.mjs'))
    fs.mkdirSync(path.join(dir, 'sub'))
    fs.writeFileSync(path.join(dir, 'sub', 'y.js'), '')
    assert.throws(() => scannedFiles(dir), (e) => e instanceof assert.AssertionError && /sub/.test(e.message))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})


// ── an oracle for the scanner ──────────────────────────────────────────
// The scanner reads imports with regexes over comment-stripped text, so a string holding `/*` can blank real
// imports and the scan passes over them. A parser is the oracle: for every file the scan covers, the scanner
// must see exactly the specifiers the parsed file names. It covers `import`, `export ... from`, `import()` and an
// Identifier `require(...)` only; member-call forms (`module.require`, `createRequire(...)(...)`, `process.binding`)
// are outside both the scanner and the oracle.
const gapsOf = (f) => scannerGaps(fs.readFileSync(f, 'utf8'))

proves('static: the scanner sees exactly the import specifiers a parser finds, in every file it covers', () => {
  const files = [...shippedFiles(), ...sourcesFiles()]
  assert.ok(files.length >= 13, 'the oracle covers both directories')
  let specifiers = 0
  for (const f of files) {
    assert.deepEqual(gapsOf(f), { unseen: [], phantom: [] }, path.basename(f))
    specifiers += parsedSpecifiers(fs.readFileSync(f, 'utf8')).length
  }
  assert.ok(specifiers >= 20, 'the oracle saw real imports, not an empty parse')
})

// The oracle itself, shown to fail where the scanner would pass silently.
const ORACLE_FIXTURES = {
  'a string holding a comment opener before an import': "const a = '/*'\nimport net from 'node:net'\nconst b = '*/'\n",
  'a line comment marker inside a string before an import': "const w = \"a//b\"; import('node:net')\n",
  'a dynamic import with a computed specifier': "const n = 'node:' + 'net'\nimport(n)\n",
  'a require with a computed specifier': "const n = 'node:' + 'net'\nrequire(n)\n",
  'a re-export': "export * from 'node:net'\nexport { a } from 'node:http'\n",
}
for (const [label, text] of Object.entries(ORACLE_FIXTURES)) {
  proves(`static: the oracle ${label === 'a re-export' ? 'agrees with the scanner on' : 'flags'} ${label}`, () => {
    const gaps = scannerGaps(text)
    if (label === 'a re-export') assert.deepEqual(gaps, { unseen: [], phantom: [] })
    else assert.notDeepEqual(gaps, { unseen: [], phantom: [] })
  })
}

// ── dynamic ────────────────────────────────────────────────────────────
const TRAPPED = [
  [globalThis, 'fetch'],
  [net.Socket.prototype, 'connect'],
  [net, 'connect'],
  [tls, 'connect'],
  [dns, 'lookup'],
  [http, 'request'],
  [https, 'request'],
  [dgram, 'createSocket'],
  [childProcess, 'spawn'],
  [childProcess, 'spawnSync'],
  [childProcess, 'exec'],
  [childProcess, 'execSync'],
  [childProcess, 'execFile'],
  [childProcess, 'execFileSync'],
  [childProcess, 'fork'],
]
const FS_ENTRY_POINTS = ['openSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'statSync', 'readdirSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'utimesSync', 'existsSync', 'rmSync', 'copyFileSync', 'truncateSync', 'ftruncateSync', 'accessSync', 'lstatSync', 'realpathSync', 'linkSync', 'symlinkSync']
const FS_WRITES = new Set(['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'utimesSync', 'rmSync', 'copyFileSync', 'truncateSync', 'linkSync', 'symlinkSync'])

/** Run `fn` with every outward entry point trapped; returns what it touched. */
function trapped(fn) {
  const hits = []
  const restore = []
  for (const [obj, name] of TRAPPED) {
    const real = obj[name]
    obj[name] = () => {
      hits.push(`${obj === globalThis ? 'global' : obj.constructor?.name ?? 'module'}.${name}`)
      throw new Error(`trapped ${name}`)
    }
    restore.push(() => { obj[name] = real })
  }
  const paths = []
  const writes = []
  for (const name of FS_ENTRY_POINTS) {
    const real = fs[name]
    fs[name] = (...args) => {
      if (typeof args[0] === 'string') {
        paths.push(path.resolve(args[0]))
        if (FS_WRITES.has(name) || (name === 'openSync' && /[wa+]/.test(String(args[1] ?? 'r')))) writes.push(path.resolve(args[0]))
      }
      return real(...args)
    }
    restore.push(() => { fs[name] = real })
  }
  try {
    fn()
  } finally {
    for (const r of restore.reverse()) r()
  }
  return { hits, paths, writes }
}

/** The whole core in one run: state-file ticks, a takeover, a failing adapter, a closed lease. */
function scenario(M) {
  const r = rig(M)
  r.writeState([entry('s1', { state: 'running', next: 'build', updatedAt: T0 - 5 * MIN }), entry('s2', { state: 'blocked', blockedOn: 'x', decision: 'pick', updatedAt: T0 - 2 * 60 * MIN })])
  const out = trapped(() => {
    r.ticks([T0, T0 + 30 * MIN])
    // a crashed holder, then a takeover
    const dead = r.open({ now: T0 + 60 * MIN, pid: 4_000_001, host: 'h' })
    void dead
    const b = r.open({ now: T0 + 61 * MIN, host: 'h', isAlive: (p) => p === process.pid })
    b.tick({ source: 'chroxy-state-file', slotStart: T0 + 60 * MIN, now: T0 + 61 * MIN })
    b.close()
    // an adapter that fails
    const cfg = M.coreConfig({ sources: { fixture: FIXTURE_CAPS } })
    const bad = r.open({ now: T0 + 90 * MIN, adapters: [fixtureAdapter('fixture', { list: [fixtureSession('a')], read: () => { throw new Error('x') } })], config: cfg })
    bad.tick({ source: 'fixture', slotStart: T0 + 90 * MIN, now: T0 + 90 * MIN })
    bad.close()
  })
  return { ...out, root: r.root }
}

proves(
  'dynamic: a full run makes no network call, starts no process and touches only the ledger directory and the state file',
  (M) => {
    const { hits, paths, writes, root } = scenario(M)
    assert.deepEqual(hits, [], 'no network or process entry point was used')
    assert.ok(paths.length > 20, 'the trap saw the run')
    const outside = [...new Set(paths.filter((p) => !(p === root || p.startsWith(root + path.sep))))]
    assert.deepEqual(outside, [], 'every path touched is under the test root, the state file and the ledger directory')
    const home = os.homedir()
    assert.ok(!paths.some((p) => p.startsWith(path.join(home, '.chroxy'))), 'the daemon\'s config directory is never touched')
    const stateWrites = writes.filter((p) => p.endsWith('session-state.json') && p !== path.join(root, 'session-state.json'))
    assert.deepEqual(stateWrites, [])
    assert.ok(!writes.includes(path.join(root, 'session-state.json')), 'the state file is never written')
  },
  {
    'a fetch is made': [edit('core.js', 'const sealed = new Map()', "try { fetch('http://127.0.0.1:9/') } catch {}\n  const sealed = new Map()")],
    'a credential file is read': [edit('file-ledger.js', "fs.mkdirSync(dir, { recursive: true, mode: 0o700 })", "try { fs.readFileSync(path.join(os.homedir(), '.chroxy', 'credentials.json')) } catch {}\n  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })")],
    'a keychain is queried': [
      edit('adapter.js', 'export const ADAPTER_MEMBERS =', "import cp from 'node:child_process'\nexport const ADAPTER_MEMBERS ="),
      edit('adapter.js', 'export function sealAdapter(adapter) {', "export function sealAdapter(adapter) {\n  try { cp.execFileSync('security', ['find-generic-password', '-s', 'x']) } catch {}"),
    ],
    'a socket is opened': [
      edit('adapter.js', 'export const ADAPTER_MEMBERS =', "import net from 'node:net'\nexport const ADAPTER_MEMBERS ="),
      edit('adapter.js', 'export function sealAdapter(adapter) {', "export function sealAdapter(adapter) {\n  try { net.connect(9, '127.0.0.1') } catch {}"),
    ],
    'the state file is written': [edit('state-file-adapter.js', "text = fs.readFileSync(path, 'utf8')", "text = fs.readFileSync(path, 'utf8'); fs.writeFileSync(path, text)")],
  },
)

/** The queue and its files in one run: a show, receipts, an acknowledgement, a deferral, junk input, a refusal. */
function exchangeScenario(M) {
  const r = xrig(M)
  r.blocked()
  const runs = [trapped(() => r.tick(T0))]
  const m = r.lines('item')[0]
  r.add('receipts.jsonl', { v: 1, key: m.key, rec: m.rec, outcome: 'delivered' }, 'junk')
  r.add('acks.jsonl', { v: 1, key: m.key, rec: m.rec, intent: 'defer', until: T0 + 20 * MIN }, { v: 1, key: m.key, rec: m.rec, intent: 'dismiss' }, 'junk')
  runs.push(trapped(() => r.tick(T0 + 5 * MIN)))
  r.running(T0 + 30 * MIN)
  runs.push(trapped(() => r.tick(T0 + 35 * MIN)))
  return { hits: runs.flatMap((x) => x.hits), paths: runs.flatMap((x) => x.paths), writes: runs.flatMap((x) => x.writes), root: r.root, lines: r.outbox().length }
}

proves(
  'dynamic: a run with the queue, its outbox and its input files makes no network call, starts no process and touches only the ledger, the state file and the exchange directory',
  (M) => {
    const { hits, paths, writes, root, lines } = exchangeScenario(M)
    assert.ok(lines >= 3, 'the scenario wrote to the outbox')
    assert.deepEqual(hits, [], 'no network or process entry point was used')
    const outside = [...new Set(paths.filter((p) => !(p === root || p.startsWith(root + path.sep))))]
    assert.deepEqual(outside, [], 'every path touched is under the test root')
    const exchangeDir = path.join(root, 'exchange')
    const written = [...new Set(writes.filter((p) => p.startsWith(exchangeDir + path.sep)).map((p) => path.basename(p)))]
    assert.deepEqual(written, ['outbox.jsonl'], 'the only file written in the exchange directory is the outbox')
  },
  {
    'a fetch is made': [edit('exchange.js', 'ex.now = now', "ex.now = now\n  try { fetch('http://127.0.0.1:9/') } catch {}")],
    'a file outside is read': [edit('inbox.js', 'let st\n  try {\n    st = fs.lstatSync(file)', "let st\n  try {\n    try { fs.readFileSync('/etc/hosts') } catch {}\n    st = fs.lstatSync(file)")],
    'an input file is written': [edit('inbox.js', 'const complete = buf.subarray', "try { fs.appendFileSync(file, '') } catch {}\n  const complete = buf.subarray")],
  },
)

function keysDeep(v, out = []) {
  if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.push(k)
      keysDeep(x, out)
    }
  }
  return out
}

proves(
  'secrets: the configuration, and the options the reconciler accepts, name no secret',
  (M) => {
    assert.deepEqual(keysDeep(M.coreConfig()).filter((k) => /secret|token|password|credential|api.?key|auth|bearer|private/i.test(k)), [])
    // a ledger written under every kind of record holds no key of that shape either
    const r = rig(M)
    r.writeState([entry('s1', { state: 'running', updatedAt: T0 - MIN })])
    r.ticks([T0])
    const recordKeys = r.records().flatMap((rec) => keysDeep(rec.body)).filter((k) => /secret|token|password|credential|api.?key|bearer/i.test(k))
    assert.deepEqual(recordKeys, [])
  },
  { 'the configuration carries a key': [edit('config.js', 'owner_name: null,', "owner_name: null,\n  api_key: 'not-a-real-key',")] },
)

void MIN
void REAL
void loadVariant
