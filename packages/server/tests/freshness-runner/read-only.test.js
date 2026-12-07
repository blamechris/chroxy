/**
 * Read-only mode writes the ledger and delivers nothing. Asserted three ways:
 * the source the runner imports (its own files and every file reachable from
 * them by relative imports) is scanned for imports and names that would send
 * anything, a full run over fixtures is made with every network and
 * child-process entry point trapped and every write recorded, and the source
 * files the run read are compared before and after, directories included. Each
 * is shown to fail on a mutant that does the forbidden thing.
 *
 * What this proves: the entry points reached through the `fs` (default or named
 * import), `fs.promises`, `net`, `http`, `https`, `dgram`, `dns`, `tls` and
 * `child_process` objects and `fetch`, looked up at call time, on the path the
 * fixtures exercise. A reference captured before the trap starts is not covered
 * by it (the before/after compare is what sees its effect), a call on a file
 * descriptor carries no path, and a package import (`@chroxy/protocol`) is
 * allowed by name and not followed.
 */

import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs, { writeFileSync as namedWriteFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { cleanupTmp, tmp } from '../freshness-core/helpers/harness.js'
import { relativeClosure, scanParsed, scanSource, scannedFiles, scannerGaps, stripComments, stripCommentsParsed } from '../freshness-core/helpers/import-scan.js'
import { FS_HOOKS, REAL_RUNNER, RUNNER_DIR, SRC, T0, cleanupVariants, install, ledgerRecords, must, mustKillRunner, runMain, snapshot, tickArgs, trapped, withEnv, world } from './helpers/runner-harness.js'

afterEach(() => cleanupTmp())
process.on('exit', cleanupVariants)

const proves = (name, check, mutants = {}) =>
  describe(name, () => {
    it('holds on the real code', async () => {
      await check(REAL_RUNNER)
    })
    for (const [label, edits] of Object.entries(mutants)) it(`mutant "${label}" fails it`, () => mustKillRunner(check, label, edits))
  })

const edit = (file, from, to) => ({ file, from, to })
const R = 'freshness-runner/run-tick.js'
const FORBIDDEN_WORDS = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|child_process|keychain|keytar|libsecret|dpapi|credential|credentials|password|passwd|apikey|api_key|webhook|discord)\b/i
const inSrc = (...f) => f.map((x) => path.join(SRC, x))
const both = (names) => new Set(names.flatMap((n) => [n, `node:${n}`]))

/** What the runner's own files may import: its own module and the five modules it is built from, and these builtins. */
const RUNNER_RULES = {
  builtins: new Set(['node:fs', 'node:path', 'node:util', 'node:url', 'node:crypto']),
  packages: new Set(),
  words: FORBIDDEN_WORDS,
  within: [RUNNER_DIR],
  files: inSrc('freshness/index.js', 'freshness-sources/index.js', 'config-dir.js', 'utils/claude-config-dir.js', 'utils/is-entry-point.js'),
}

/**
 * What every other file in the runner's relative-import closure may import. None of these opens a socket, starts a
 * process, loads code by name or reads a credential store; every network, process, worker, inspector and
 * module-loading builtin is absent.
 */
const CLOSURE_BUILTINS = both([
  'fs', // reads the sources, and the ledger's own files (what it writes is held to the ledger directory by the dynamic trap)
  'fs/promises', // the daemon's no-follow open helper, reached through the transcript locator
  'path', // path arithmetic
  'os', // the host name in the lease and the home directory behind the config directory
  'crypto', // hashing and random identifiers
  'util', // argument parsing in the runner's command line
  'url', // file URL to path
])
const CLOSURE_RULES = {
  builtins: CLOSURE_BUILTINS,
  packages: new Set(['@chroxy/protocol']), // the wire schema: pure parsing; not followed by this scan
  words: FORBIDDEN_WORDS,
  anyRelative: true, // the closure walk follows every relative import, so each target is scanned in turn
}
/** Forbidden words that two shared daemon utilities in the closure carry as data (a redaction pattern, a comment), by `src`-relative path. */
const WORD_EXEMPT = {
  'redaction.js': new Set(['password', 'credential', 'apikey', 'api_key', 'discord']), // the log redactor names what it masks: key-name patterns, a Discord webhook URL pattern; it imports nothing
  'utils/read-limiter.js': new Set(['credential']), // a comment and the label of its per-connection counter
}

const relSrc = (f) => path.relative(SRC, f).split(path.sep).join('/')
const rulesFor = (file) => {
  if (file === RUNNER_DIR || file.startsWith(RUNNER_DIR + path.sep)) return RUNNER_RULES
  const allowWords = WORD_EXEMPT[relSrc(file)]
  return allowWords ? { ...CLOSURE_RULES, allowWords } : CLOSURE_RULES
}

/** The runner's own files and where the walk starts: the command line and every file the module directory lists. */
const runnerStarts = () => [path.join(RUNNER_DIR, 'cli.js'), ...scannedFiles(RUNNER_DIR)]

/**
 * Every file the runner can reach by relative imports, and everything that would let a file send something:
 * what the walk could not follow, a forbidden import or name (specifiers read off a parse tree), and any
 * specifier the regex scanner misses (so the scanner the other proofs use is checked on these files too).
 */
function scanClosure(read) {
  const { files, problems } = relativeClosure(runnerStarts(), read)
  const violations = problems.map((p) => p.replace(SRC + path.sep, ''))
  for (const [file, text] of files) {
    if (!file.endsWith('.js')) continue
    let found
    let gaps
    try {
      found = scanParsed(file, text, rulesFor(file))
      gaps = scannerGaps(text)
    } catch {
      continue // does not parse: already a problem
    }
    for (const v of found) violations.push(`${relSrc(file)}: ${v}`)
    const unseen = gaps.unseen.filter((s) => s !== '<non-literal>')
    if (unseen.length || gaps.phantom.length) violations.push(`${relSrc(file)}: the regex scanner and the parser disagree (${[...unseen, ...gaps.phantom].join(', ')})`)
  }
  for (const k of Object.keys(WORD_EXEMPT)) if (!files.has(path.join(SRC, k))) violations.push(`${k}: has a word exemption but is not in the closure`)
  return { files: [...files.keys()], violations }
}

/** What a runner source text imports that is not allowed, and every forbidden name it uses. */
const scanRunnerSource = (file, text) => scanSource(file, text, RUNNER_RULES)

proves('static: nothing shipped under src/freshness-runner imports a network, process, credential or delivery module or names one', () => {
  const files = scannedFiles(RUNNER_DIR)
  assert.ok(files.length >= 4, 'the scan covers the module')
  for (const f of files) assert.deepEqual(scanRunnerSource(f, fs.readFileSync(f, 'utf8')), [], path.basename(f))
})

proves('static: nothing the runner reaches by relative imports imports a network, process, credential or delivery module, loads code by a computed name or names one', () => {
  const { files, violations } = scanClosure()
  assert.deepEqual(violations, [])
  const rel = files.map(relSrc)
  for (const needed of ['freshness-runner/cli.js', 'freshness/index.js', 'freshness-sources/index.js', 'freshness/file-ledger.js']) assert.ok(rel.includes(needed), `the closure contains ${needed}`)
  for (const f of scannedFiles(RUNNER_DIR)) assert.ok(files.includes(f), `the closure contains ${path.basename(f)}`)
})

const INJECTED = {
  'a socket module': "import net from 'node:net'",
  'a dynamic http import': "const h = () => import('node:http')",
  'a child process import': "import cp from 'node:child_process'",
  'a child process require': "const cp = require('node:child_process')",
  'a package import': "import keytar from 'keytar'",
  'an import of the session manager': "import { SessionManager } from '../session-manager.js'",
  'an import of the discord sink': "import { send } from '../discord-sink.js'",
  'a bare fetch': "const f = () => fetch('http://example.invalid')",
  'a websocket': 'const w = new WebSocket("ws://x")',
}
for (const [label, line] of Object.entries(INJECTED)) {
  proves(`static: the scan flags ${label}`, () => {
    const file = path.join(RUNNER_DIR, 'run-tick.js')
    assert.notDeepEqual(scanRunnerSource(file, fs.readFileSync(file, 'utf8') + '\n' + line + '\n'), [])
  })
}

// The closure scan, shown to fail on each forbidden thing added to a real file OUTSIDE src/freshness-runner,
// which the scan of the runner's own files never read.
const CLOSURE_INJECTED = {
  'a socket module in the core index': ['freshness/index.js', "import net from 'node:net'"],
  'a child process require in the ledger': ['freshness/file-ledger.js', "const cp = require('node:child_process')"],
  'a dynamic http import in the transcript readers index': ['freshness-sources/index.js', "const h = () => import('node:http')"],
  'a computed import() in the core index': ['freshness/index.js', "const n = 'node:' + 'net'\nimport(n)"],
  'a computed require() in the transcript readers index': ['freshness-sources/index.js', "const n = 'node:' + 'net'\nrequire(n)"],
  'a package import in the transcript readers index': ['freshness-sources/index.js', "import keytar from 'keytar'"],
  'a bare fetch in the ledger': ['freshness/file-ledger.js', "const f = () => fetch('http://example.invalid')"],
  'an import that pulls the daemon in': ['freshness/index.js', "import '../session-manager.js'"],
  'an import of a file that does not exist': ['freshness/index.js', "import '../no-such-module.js'"],
  'a bare fetch hidden between strings holding a comment opener and closer': ['freshness/index.js', "const a = '/*'\nfetch('http://example.invalid')\nconst b = '*/'"],
  'a socket import hidden by a string holding a comment opener': ['freshness/index.js', "const a = '/*'\nimport net from 'node:net'\nconst b = '*/'"],
}
for (const [label, [name, line]] of Object.entries(CLOSURE_INJECTED)) {
  proves(`static: the closure scan flags ${label}`, () => {
    const target = path.join(SRC, name)
    const read = (f) => fs.readFileSync(f, 'utf8') + (f === target ? '\n' + line + '\n' : '')
    assert.deepEqual(scanClosure().violations, [], 'the real closure is clean')
    assert.notDeepEqual(scanClosure(read).violations, [])
  })
}

proves('static: comments are found by the parser, so a string holding a comment opener hides no word', () => {
  const text = "const a = '/*'\nfetch('http://x')\nconst b = '*/'\n// fetch in a comment\n/* fetch in a block */\n"
  assert.ok(!stripComments(text).includes('fetch'), 'the regex strip eats the code between the strings')
  assert.ok(stripCommentsParsed(text).includes("fetch('http://x')"), 'the parser strip keeps it')
  assert.equal(stripCommentsParsed(text).split('fetch').length - 1, 1, 'and blanks the real comments')
  assert.deepEqual(scanParsed('x.js', text, CLOSURE_RULES), ['uses fetch'])
  assert.deepEqual(scanSource('x.js', text, CLOSURE_RULES), ['uses fetch'])
})

proves('static: the closure walk follows every form of relative import and reports what it cannot follow', () => {
  const dir = fs.realpathSync.native(tmp())
  const w = (name, text) => fs.writeFileSync(path.join(dir, name), text)
  w('start.js', "import './a.js'\nexport * from './b.js'\nexport { x } from './c.js'\nconst d = () => import('./d.js')\nconst e = require('./e.js')\n")
  for (const n of ['a', 'b', 'c', 'd', 'e']) w(`${n}.js`, n === 'e' ? "import './deep.js'\n" : '')
  w('deep.js', '')
  const { files, problems } = relativeClosure([path.join(dir, 'start.js')])
  assert.deepEqual([...files.keys()].map((f) => path.basename(f)).sort(), ['a.js', 'b.js', 'c.js', 'd.js', 'deep.js', 'e.js', 'start.js'])
  assert.deepEqual(problems, [])
  w('bad.js', "import('./' + 'a.js')\nimport './missing.js'\nimport './data.json'\n")
  w('data.json', '{}')
  const bad = relativeClosure([path.join(dir, 'bad.js')])
  assert.equal(bad.problems.length, 3, bad.problems.join('; '))
  assert.ok(bad.problems.some((p) => /computed name/.test(p)) && bad.problems.some((p) => /missing\.js/.test(p)) && bad.problems.some((p) => /not a \.js file/.test(p)))
})

/** A full read-only run over fixtures, trapped; every source and ledger path is a temp path. */
function fullRun(M) {
  const w = world()
  const i = install()
  const before = snapshot(w.root)
  const { result, hits, writes } = trapped(() => runMain(M, tickArgs(w), { packageRoot: i.pkg, now: T0 }))
  return { w, i, before, result, hits, writes }
}

proves(
  'a read-only run makes no network or child-process call and writes only the ledger',
  (M) => {
    const { w, i, before, result, hits, writes } = must(() => fullRun(M), 'the run')
    assert.equal(result.code, 0, result.err)
    assert.deepEqual(hits, [], 'no network or child-process entry point was called')
    const ledgerDir = path.resolve(w.ledgerDir)
    const outside = [...new Set(writes)].filter((p) => p !== ledgerDir && !p.startsWith(ledgerDir + path.sep))
    assert.deepEqual(outside, [], 'nothing outside the ledger directory was written')
    assert.ok(writes.some((p) => p.startsWith(ledgerDir)), 'the ledger was written')
    // The sources are exactly as they were.
    const after = snapshot(w.root)
    for (const [file, bytes] of Object.entries(before)) assert.equal(after[file], bytes, `${file} is unchanged`)
    assert.deepEqual(Object.keys(after).filter((f) => !(f in before)).filter((f) => !f.startsWith('ledger')), [], 'no other file appeared')
    assert.ok(ledgerRecords(w).some((r) => r.kind === 'check'), 'the ledger holds the checks')
    assert.deepEqual(Object.keys(JSON.parse(result.out)).sort(), ['build', 'failed', 'ledger', 'mode', 'slot_start', 'sources'])
    assert.equal(JSON.parse(result.out).mode, 'read-only')
    assert.ok(i.pkg)
  },
  {
    'a fetch is made': [edit(R, 'const sources = []', "try { fetch('http://127.0.0.1:9/') } catch {}\n  const sources = []")],
    'a socket is opened': [edit(R, 'const sources = []', "try { net.connect(9, '127.0.0.1') } catch {}\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport net from 'node:net'")],
    'an http request is made': [edit(R, 'const sources = []', "try { http.request('http://127.0.0.1:9/') } catch {}\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport http from 'node:http'")],
    'a process is spawned': [edit(R, 'const sources = []', "try { cp.execFileSync('true') } catch {}\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport cp from 'node:child_process'")],
    'the state file is written': [edit(R, 'const sources = []', "fs.appendFileSync(paths.stateFile, ' ')\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport fs from 'node:fs'")],
    'a file is written beside the ledger': [edit(R, 'const sources = []', "fs.writeFileSync(path.join(path.dirname(ledger), 'outbox.json'), '{}')\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport fs from 'node:fs'")],
    // A read-only open is not write intent and an fd metadata call carries no path: only the snapshot sees these.
    'the state file metadata is changed through a descriptor': [edit(R, 'const sources = []', "const fd = fs.openSync(paths.stateFile, 'r'); try { fs.futimesSync(fd, 1, 1) } catch {} try { fs.fchmodSync(fd, 0o444) } catch {} fs.closeSync(fd)\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport fs from 'node:fs'")],
    // Each of these writes to a path under a directory that does not exist, so the real call fails (caught) and only the trap's record of the operand can fail the check.
    'a file is renamed out of the ledger directory': [edit(R, 'const sources = []', "try { fs.renameSync(path.join(ledger, 'ledger.jsonl.none'), path.join(path.dirname(ledger), 'nodir', 'moved')) } catch {}\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport fs from 'node:fs'")],
    'a file is copied out of the ledger directory': [edit(R, 'const sources = []', "try { fs.cpSync(path.join(ledger, 'ledger.jsonl.none'), path.join(path.dirname(ledger), 'nodir', 'copy')) } catch {}\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport fs from 'node:fs'")],
    'a file is appended through fs.promises': [edit(R, 'const sources = []', "fs.promises.appendFile(path.join(path.dirname(ledger), 'nodir', 'late.txt'), 'x').catch(() => {})\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport fs from 'node:fs'")],
    'a file is opened with a numeric write flag': [edit(R, 'const sources = []', "try { fs.closeSync(fs.openSync(path.join(path.dirname(ledger), 'nodir', 'x'), fs.constants.O_WRONLY | fs.constants.O_CREAT)) } catch {}\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport fs from 'node:fs'")],
    'a write stream is created outside': [edit(R, 'const sources = []', "fs.createWriteStream(path.join(path.dirname(ledger), 'nodir', 'x')).on('error', () => {})\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport fs from 'node:fs'")],
    'a directory is removed outside': [edit(R, 'const sources = []', "try { fs.rmdirSync(path.join(path.dirname(ledger), 'nodir')) } catch {}\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport fs from 'node:fs'")],
    'a file is opened with a Buffer path': [edit(R, 'const sources = []', "try { fs.writeFileSync(Buffer.from(path.join(path.dirname(ledger), 'nodir', 'x')), '') } catch {}\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport fs from 'node:fs'")],
    // The reference is taken at module load, before the trap starts, so only the before/after compare can see it.
    'an empty directory is created under the watched root with a reference taken before the trap': [edit(R, 'const sources = []', "stray(path.join(path.dirname(ledger), 'stray'))\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport fs from 'node:fs'\nconst stray = fs.mkdirSync")],
    // A named import is a binding the trap reaches only through syncBuiltinESMExports.
    'a file is written through a named writeFileSync import in the ledger': [
      edit('freshness/file-ledger.js', "import fs from 'node:fs'", "import fs from 'node:fs'\nimport { writeFileSync as sneaky } from 'node:fs'"),
      edit('freshness/file-ledger.js', 'fs.mkdirSync(dir, { recursive: true, mode: 0o700 })', "try { sneaky(path.join(path.dirname(dir), 'nodir', 'x'), '') } catch {}\n  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })"),
    ],
    'a file is appended through a named fs/promises import in the ledger': [
      edit('freshness/file-ledger.js', "import fs from 'node:fs'", "import fs from 'node:fs'\nimport { appendFile as sneaky } from 'node:fs/promises'"),
      edit('freshness/file-ledger.js', 'fs.mkdirSync(dir, { recursive: true, mode: 0o700 })', "sneaky(path.join(path.dirname(dir), 'nodir', 'x'), '').catch(() => {})\n  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })"),
    ],
    'a process is spawned through a named import': [edit(R, 'const sources = []', "try { spawnSync('true') } catch {}\n  const sources = []"), edit(R, "import path from 'node:path'", "import path from 'node:path'\nimport { spawnSync } from 'node:child_process'")],
  },
)

proves(
  'a run twice in one slot ticks once, and a source whose tick fails does not stop the others',
  (M) => {
    const w = world()
    const i = install()
    const first = runMain(M, tickArgs(w), { packageRoot: i.pkg, now: T0 })
    const second = runMain(M, tickArgs(w), { packageRoot: i.pkg, now: T0 + 60_000 })
    assert.equal(first.code, 0, first.err)
    assert.equal(second.code, 0, second.err)
    assert.equal(JSON.parse(second.out).sources.every((s) => s.skipped === 'closed'), true)
    assert.equal(ledgerRecords(w).filter((r) => r.kind === 'tick').length, 6)
    // A source with no adapter fails its tick; the other two still ran.
    const w2 = world()
    let run
    assert.doesNotThrow(() => { run = M.runTick({ ledgerDir: w2.ledgerDir, build: { install: 'pinned', commit: 'a'.repeat(40), daemon_version: '0.11.10' }, stateFile: w2.stateFile, registryDir: w2.registryDir, projectsDir: w2.projectsDir, now: T0, adapters: [M.createStateFileAdapter({ path: w2.stateFile })] }) }, 'a source whose tick fails is recorded as failed, and does not stop the others')
    assert.deepEqual(run.failed, ['claude-session-registry', 'claude-transcript'])
    assert.deepEqual(run.sources.filter((s) => s.ok).map((s) => s.source), ['chroxy-state-file'])
    assert.deepEqual(run.sources.filter((s) => !s.ok).map((s) => [s.error, s.code]), [['Error', null], ['Error', null]])
  },
  {
    'a failing source stops the run': [edit(R, "sources.push({ source, ok: false, error: err?.name ?? 'Error', code: typeof err?.code === 'string' ? err.code : null })", 'throw err')],
    'the failure code is not reported': [edit(R, "code: typeof err?.code === 'string' ? err.code : null", 'code: undefined')],
    'a failing source is counted as ok': [edit(R, 'failed: sources.filter((s) => !s.ok).map((s) => s.source)', 'failed: []')],
  },
)

proves(
  'default paths resolve as the daemon resolves them, and each can be overridden',
  (M) => {
    const root = fs.realpathSync.native(world().root)
    const cfg = path.join(root, 'chroxy-home')
    const claude = path.join(root, 'claude-home')
    fs.mkdirSync(claude)
    const d = withEnv({ CHROXY_CONFIG_DIR: cfg, CLAUDE_CONFIG_DIR: claude }, () => M.defaultSourcePaths(process.env))
    assert.deepEqual(d, { stateFile: path.join(cfg, 'session-state.json'), registryDir: path.join(claude, 'sessions'), projectsDir: path.join(claude, 'projects') })
  },
  {
    'the state file has another name': [edit(R, "configPath('session-state.json')", "configPath('state.json')")],
    'the registry is read from the projects directory': [edit(R, "path.join(claudeConfigDir(env), 'sessions')", "path.join(claudeConfigDir(env), 'projects')")],
    'the projects directory ignores the claude config dir': [edit(R, 'projectsDir: claudeProjectsDir(env)', "projectsDir: path.join(path.dirname(configPath('x')), 'projects')")],
  },
)

// ── the trap and the compare, shown directly ────────────────────────────
// Each call below names paths under a directory that does not exist, so the real call fails and what is asserted is
// only what the trap recorded.
const noop = () => {}

/** Call one hooked entry point with a nonsense operand list; a failure of the real call is expected and ignored. */
async function callHook({ host, name, paths, writeIntentArg }, operands) {
  const target = host === 'fs' ? fs : fs.promises
  const args = [...operands.slice(0, paths)]
  if (writeIntentArg !== undefined) args.push('w')
  let out
  try {
    out = host === 'promises' ? target[name](...args) : name.endsWith('Sync') || name === 'createWriteStream' ? target[name](...args) : target[name](...args, noop)
  } catch {
    return
  }
  if (name === 'createWriteStream') out.on('error', noop).destroy()
  if (host === 'promises') await out.catch(noop)
}

describe('the trap records every path operand of every write entry point', () => {
  it('hooks every row of the sandbox table on the sync, callback and promise surfaces, and records both operands', async () => {
    const root = fs.realpathSync.native(tmp())
    const operands = [path.join(root, 'nodir', 'first'), path.join(root, 'nodir', 'second')]
    const seen = []
    for (const hook of FS_HOOKS) {
      const target = hook.host === 'fs' ? fs : fs.promises
      if (typeof target[hook.name] !== 'function') continue // absent on this platform or Node
      const pending = []
      const { writes } = trapped(() => pending.push(callHook(hook, operands)))
      await Promise.all(pending)
      assert.deepEqual([...new Set(writes)], operands.slice(0, hook.paths), `${hook.host}.${hook.name}`) // a hook can reach another (appendFileSync calls writeFileSync), so compare the distinct paths
      seen.push(`${hook.host}.${hook.name}`)
    }
    for (const hooked of ['fs.renameSync', 'fs.copyFileSync', 'fs.linkSync', 'fs.symlinkSync', 'fs.cpSync', 'fs.rmdirSync', 'fs.mkdtempSync', 'fs.chmodSync', 'fs.openSync', 'fs.open', 'fs.createWriteStream', 'fs.writeFile', 'promises.writeFile', 'promises.appendFile', 'promises.rename', 'promises.rm', 'promises.mkdir', 'promises.open', 'promises.cp', 'promises.copyFile', 'promises.unlink', 'promises.link', 'promises.symlink', 'promises.chmod', 'promises.truncate', 'promises.utimes']) assert.ok(seen.includes(hooked), `${hooked} is hooked`)
  })

  it('records a write-flag open, a numeric write flag, a Buffer path and a URL path, and not a read open or a descriptor', () => {
    const root = fs.realpathSync.native(tmp())
    const p = (n) => path.join(root, 'nodir', n)
    const attempt = (fn) => {
      try {
        fn()
      } catch {
        // the real call fails: the directory does not exist
      }
    }
    const { writes } = trapped(() => {
      attempt(() => fs.openSync(p('string-w'), 'w'))
      attempt(() => fs.openSync(p('read-only'), 'r'))
      attempt(() => fs.openSync(p('no-flag')))
      for (const [n, flag] of [['wronly', fs.constants.O_WRONLY], ['rdwr', fs.constants.O_RDWR], ['creat', fs.constants.O_RDONLY | fs.constants.O_CREAT], ['append', fs.constants.O_APPEND], ['trunc', fs.constants.O_TRUNC]]) attempt(() => fs.openSync(p(n), flag))
      attempt(() => fs.openSync(p('numeric-read'), fs.constants.O_RDONLY))
      attempt(() => fs.writeFileSync(Buffer.from(p('buffer')), ''))
      attempt(() => fs.writeFileSync(pathToFileURL(p('url')), ''))
      attempt(() => fs.writeFileSync(7, ''))
    })
    assert.deepEqual(writes, ['string-w', 'wronly', 'rdwr', 'creat', 'append', 'trunc', 'buffer', 'url'].map(p))
  })

  it('reaches a named import of a node:fs function, and restores every function it replaced', () => {
    const root = fs.realpathSync.native(tmp())
    const target = path.join(root, 'nodir', 'named')
    const before = [fs.writeFileSync, fs.promises.writeFile, fs.createWriteStream, namedWriteFileSync]
    const { writes } = trapped(() => {
      try {
        namedWriteFileSync(target, '')
      } catch {
        // the real call fails: the directory does not exist
      }
    })
    assert.deepEqual(writes, [target])
    assert.deepEqual([fs.writeFileSync, fs.promises.writeFile, fs.createWriteStream, namedWriteFileSync], before, 'the default and the named binding are what they were')
  })

  it('restores everything when the run throws', () => {
    const before = [fs.writeFileSync, fs.renameSync, fs.promises.rename, fs.createWriteStream, globalThis.fetch]
    assert.throws(() => trapped(() => {
      throw new Error('the run failed')
    }), /the run failed/)
    assert.deepEqual([fs.writeFileSync, fs.renameSync, fs.promises.rename, fs.createWriteStream, globalThis.fetch], before)
  })
})

describe('the before/after compare sees directories as well as file bytes', () => {
  it('differs when an empty directory is added or removed, or a file changes or appears', () => {
    const root = fs.realpathSync.native(tmp())
    fs.mkdirSync(path.join(root, 'keep'))
    fs.mkdirSync(path.join(root, 'gone'))
    fs.writeFileSync(path.join(root, 'keep', 'f.txt'), 'one')
    const base = snapshot(root)
    assert.deepEqual(Object.keys(base).sort(), ['gone/', 'keep/', 'keep/f.txt'])
    assert.deepEqual(snapshot(root), base, 'an untouched tree is equal')
    fs.mkdirSync(path.join(root, 'keep', 'empty'))
    assert.notDeepEqual(snapshot(root), base)
    fs.rmdirSync(path.join(root, 'keep', 'empty'))
    fs.rmdirSync(path.join(root, 'gone'))
    assert.notDeepEqual(snapshot(root), base)
    fs.mkdirSync(path.join(root, 'gone'))
    assert.deepEqual(Object.keys(snapshot(root)), Object.keys(base), 'the same names')
    fs.writeFileSync(path.join(root, 'keep', 'f.txt'), 'two')
    assert.notDeepEqual(snapshot(root), base)
    fs.writeFileSync(path.join(root, 'keep', 'f.txt'), 'one')
    const again = snapshot(root)
    const file = path.join(root, 'keep', 'f.txt')
    const mode = fs.statSync(file).mode & 0o7777
    fs.chmodSync(file, mode ^ 0o200) // the owner write bit: POSIX sees it, and Windows maps it to the read-only attribute (it ignores the execute bit)
    assert.notDeepEqual(snapshot(root), again, 'a mode change')
    fs.chmodSync(file, mode)
    assert.deepEqual(snapshot(root), again)
    fs.utimesSync(file, 1, 1)
    assert.notDeepEqual(snapshot(root), again, 'a modification time change')
    fs.utimesSync(path.join(root, 'keep'), 1, 1)
    const dirBase = snapshot(root)
    fs.utimesSync(path.join(root, 'keep'), 2, 2)
    assert.notDeepEqual(snapshot(root), dirBase, 'a directory modification time change')
  })
})
