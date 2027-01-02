/** Separate comparison walk: no refusal here changes the v2 direct scan. */
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { copyIO, contained } from './folder-trust-copy-io.js'
import { proveWorktree } from './folder-trust-worktree.js'
import { parseCopyIndex, MAX_INDEX_BYTES } from './folder-trust-index.js'
import { classifyCopyDocument, copyPolicy } from './folder-trust-copy-policy.js'
import { hasUnsettledName, UNKNOWN_TEXT } from './folder-trust.js'
import { claudeConfigDir } from './utils/claude-config-dir.js'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const instructions = new Set(['claude.md', 'claude.local.md', 'agents.md'])
// Files Claude never loads with the user and project sources. Only a FILE directly in
// `.claude` (or a `.DS_Store` file) is skipped: a skill folder may carry any of these names.
const omittedFile = (rawName, parts) => rawName === '.DS_Store' || (parts.length === 1 && ['settings.local.json', 'scheduled_tasks.lock'].includes(rawName))
const slash = (p) => p.split(sep).join('/')
// Upper then lower: a case-insensitive volume opens `.mcp.j\u017fon` (long s) as `.mcp.json`.
const fold = (p) => p.normalize('NFC').toUpperCase().toLowerCase()
// Names Claude opens by path. Folding above cannot copy every filesystem's own rules, so
// a folder holding any non-ASCII name is also asked for each of these directly.
const loadedNames = ['.claude', '.mcp.json', 'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md']
const loadedInClaude = [...loadedNames, 'settings.json', 'rules', 'skills', 'agents', 'commands', 'workflows', 'output-styles', '.claude-plugin', 'plugin.json']
const refuseHiddenAlias = (dir, children, inClaude) => {
  if (children.every((c) => /^[\x20-\x7e]*$/.test(c.name))) return
  const listed = new Set(children.map((c) => fold(c.name)))
  for (const name of inClaude ? loadedInClaude : loadedNames) {
    if (!listed.has(fold(name)) && !absent(join(dir, name))) throw new Error('loaded file under another name')
  }
}
const absent = (p) => {
  try {
    lstatSync(p)
    return false
  } catch (e) {
    if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(e.code)) return true
    throw e
  }
}
const relativeKey = (root, path) => slash(relative(root, path))

export function copySetDigest(entries) { return hash(JSON.stringify(entries)) }

const MAX_IMPORT_RUN = 1024
const MAX_IMPORT_CANDIDATES = 50_000 // per file: it bounds the work

/** The text after each `@`, up to a space, or null when it cannot be checked.
 * Claude reads imports from parsed Markdown, so what ends a path depends on emphasis,
 * links and more. Rather than copy that parser, the caller tries every prefix of a run.
 * Prefixes cannot cover text the parser rewrites (a backslash escape, a removed comment)
 * or a run of unusual length, so those refuse the copy.
 */
export function copyImportRuns(text) {
  const runs = new Set()
  const run = new RegExp(`(?:\\\\[ \\t]|\\S){1,${MAX_IMPORT_RUN + 1}}`, 'y')
  let candidates = 0
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    run.lastIndex = at + 1
    const found = run.exec(text)?.[0]
    if (!found || runs.has(found)) continue
    candidates += found.length
    if (found.length > MAX_IMPORT_RUN || candidates > MAX_IMPORT_CANDIDATES) return null
    if (/\\(?![ \t])|<!--/.test(found)) return null
    runs.add(found)
  }
  return [...runs]
}

/** Every path a run could name, one at a time: a list of them could exhaust memory. */
export function* copyImportCandidates(run) {
  let end = 0
  for (const char of run) { // whole characters: half an emoji is not a name
    end += char.length
    yield run.slice(0, end).replace(/\\([ \t])/g, '$1')
  }
}

export function scanCopySet(cwd, { main = cwd, isCopy = false, io = copyIO(), platform, ancestorMainSet } = {}) {
  const entries = new Map()
  const spelling = new Map()
  const copyRefusals = []
  const counts = { claude: 0, instructions: 0, mcp: 0, imports: 0 }
  let root
  let mainRoot
  let userDir
  let userPath
  const refused = (reason, path) => {
    if (copyRefusals.length >= 10 || copyRefusals.some((r) => r.reason === reason && r.path === path)) return
    copyRefusals.push({ reason, ...(path ? { path } : {}) })
  }
  const keyFor = (path, forceNs) => {
    if (forceNs === 'anc') return { ns: 'anc', path: relativeKey(mainRoot, path) }
    if (contained(root, path)) return { ns: 'rel', path: relativeKey(root, path) }
    if (isCopy && contained(mainRoot, root) && contained(mainRoot, path)) return { ns: 'anc', path: relativeKey(mainRoot, path) }
    return { ns: 'abs', path }
  }
  const put = (path, sha256, group, forceNs, linkTarget) => {
    const key = keyFor(path, forceNs)
    const id = `${key.ns}:${key.path}`
    const normalized = `${key.ns}:${fold(key.path)}`
    if (spelling.has(normalized) && spelling.get(normalized) !== id) throw new Error('colliding paths')
    spelling.set(normalized, id)
    const entry = { ...key, sha256, ...(linkTarget ? { linkTarget } : {}) }
    const old = entries.get(id)
    if (old && JSON.stringify(old) !== JSON.stringify(entry)) throw new Error('file changed')
    if (!old) counts[group]++
    entries.set(id, entry)
  }
  const checkedIndexes = new Set()
  function indexAt(dir) {
    const git = join(dir, '.git')
    if (absent(git)) return
    let admin = git
    const st = io.observe(git)
    // The checkout's own `.git` may be a link to a real folder, which direct trust accepts.
    // Any other linked `.git` stays refused.
    const linked = st.isSymbolicLink()
    if (linked) {
      if (isCopy || dir !== root) throw new Error('symlinked index location')
      admin = io.real(git)
      if (hasUnsettledName(admin) || !io.observe(admin).isDirectory()) throw new Error('invalid git directory')
    } else if (st.isFile()) {
      const text = io.read(git, 4096, true).toString('utf8')
      const match = /^gitdir: ([^\r\n\0]+)\r?\n?$/.exec(text)
      if (!match) throw new Error('invalid git pointer')
      admin = io.real(resolve(dir, match[1]))
    } else if (!st.isDirectory()) throw new Error('invalid git directory')
    const path = join(admin, 'index')
    if (checkedIndexes.has(path)) return
    checkedIndexes.add(path)
    const paths = parseCopyIndex(io.read(path, MAX_INDEX_BYTES, true))
    if (!paths || paths.some((p) => p.split('/').some((c) => fold(c) === 'node_modules'))) throw new Error('index not eligible')
    // The folder was read in full, but proveWorktree never accepts a main whose `.git` is a link.
    if (linked) refused('linked_git')
  }
  const followedImports = new Set()
  function imports(path, text, hops, chain) {
    const physical = io.real(path)
    if (chain.has(physical)) throw new Error('import cycle')
    const next = new Set([...chain, physical])
    const runs = copyImportRuns(text)
    if (!runs) {
      refused('unverifiable', path)
      return
    }
    // Claude resolves a relative import beside the REAL file. Compare the one beside the
    // link too, so neither reading of a linked file or folder goes unchecked.
    const bases = [...new Set([dirname(physical), dirname(path)])]
    for (const run of runs) for (const token of copyImportCandidates(run)) {
      if (token === '~') importFile(homedir(), '')
      else if (token.startsWith('~/')) importFile(homedir(), token.slice(2))
      else for (const base of bases) importFile(base, token)
    }
    function importFile(base, token) {
      io.check()
      const target = resolve(base, token)
      // Claude may open another spelling than the one written, even where this one is absent.
      if (token !== token.normalize('NFC') || UNKNOWN_TEXT.test(token) || hasUnsettledName(base)) return refused('unverifiable', path)
      if (absent(target) || statSync(target).isDirectory()) return // only existing files count
      if (hops >= 4) throw new Error('import depth')
      const real = io.real(target)
      if (hasUnsettledName(real)) return refused('unverifiable', path)
      if (next.has(real)) throw new Error('import cycle')
      const id = `${path}\0${target}\0${hops}`
      if (followedImports.has(id)) return
      followedImports.add(id)
      visit(target, { selected: true, group: 'imports', instruction: true, hops: hops + 1, chain: next }, new Set(), 0)
    }
  }
  function visit(path, context, stack, depth) {
    io.check()
    const st = io.observe(path)
    const real = io.real(path)
    // The user's own folder loads for every session. A link to it from a checkout does not get this pass.
    if (path === userPath || (real === userDir && !st.isSymbolicLink())) return
    const name = fold(basename(path))
    // Path below the OUTERMOST .claude: a nested one is still inside the outer rules or skills.
    const parts = !context.inClaude && name === '.claude' ? [] : [...(context.claudeParts ?? []), name]
    const inClaude = context.inClaude || name === '.claude'
    const selected = context.selected || inClaude || instructions.has(name) || name === '.mcp.json'
    if (name === '.git') {
      if (basename(path) !== '.git') throw new Error('ambiguous repository folder')
      // Repository data, unless it is a folder where a skill or rule could sit.
      if (parts.length > 1 && inClaude && !st.isFile()) throw new Error('repository folder inside Claude files')
      return
    }
    const actual = io.observe(real)
    if (inClaude && actual.isFile() && omittedFile(basename(path), parts)) return
    if (name === '.claude-plugin' || name === 'plugin.json' || (inClaude && name === 'workflows')) refused('runs_commands', path)
    if (st.isSymbolicLink()) {
      if (hasUnsettledName(real)) refused('unverifiable', path)
      // A copy link binds its repo-relative target AND loaded bytes. Outside links never qualify.
      if (!contained(root, real) || relativeKey(root, real).split('/').some((c) => fold(c) === '.git')) throw new Error('link outside comparison')
      if (stack.has(real)) throw new Error('link cycle')
    }
    if (actual.isDirectory()) {
      if (stack.has(real)) throw new Error('directory cycle')
      if (path !== root) {
        const proof = proveWorktree(path, { io, platform })
        if (proof && io.same(proof.main, mainRoot)) {
          if (isCopy) throw new Error('nested worktree')
          return
        }
        if (isCopy && proof) throw new Error('nested worktree')
      }
      if (basename(path) === 'node_modules' && !inClaude) return
      indexAt(path)
      if (st.isSymbolicLink() && selected) put(path, hash(`dirlink:${relativeKey(root, real)}`), 'claude', context.ns, relativeKey(root, real))
      const next = new Set([...stack, real])
      const children = io.list(path, depth)
      refuseHiddenAlias(path, children, inClaude)
      for (const child of children) visit(join(path, child.name), { ...context, inClaude, claudeParts: inClaude ? parts : [], selected: context.selected, instruction: false }, next, depth + 1)
      if (st.isSymbolicLink() && selected && real !== path) visit(real, { ...context, inClaude, selected: true }, stack, depth)
      return
    }
    if (!selected) return
    if (!actual.isFile()) throw new Error('nonregular compared file')
    const buf = io.read(path)
    const group = context.group || (name === '.mcp.json' ? 'mcp' : instructions.has(name) ? 'instructions' : 'claude')
    const linkTarget = st.isSymbolicLink() ? relativeKey(root, real) : undefined
    put(path, hash(buf), group, context.ns, linkTarget)
    let kind = name === '.mcp.json' ? 'mcp' : name === 'settings.json' && inClaude ? 'settings' : null
    if (!kind && inClaude && name.endsWith('.md')) kind = 'frontmatter'
    if (kind) {
      const why = classifyCopyDocument(buf.toString('utf8'), kind)
      if (why) refused(why, path)
    }
    if (context.instruction || instructions.has(name) || (inClaude && parts.includes('rules'))) imports(path, buf.toString('utf8'), context.hops ?? 0, context.chain ?? new Set())
    if (st.isSymbolicLink() && real !== path) visit(real, { ...context, selected: true, inClaude, group }, stack, depth)
  }
  try {
    root = io.real(cwd)
    mainRoot = io.real(main)
    if (hasUnsettledName(root)) refused('unverifiable', root)
    userPath = resolve(claudeConfigDir())
    try { userDir = realpathSync.native(claudeConfigDir()) } catch { userDir = resolve(claudeConfigDir()) }
    indexAt(root)
    visit(root, {}, new Set(), 0)
    // Ancestors are locations, not recursive repository walks. Their whole .claude trees
    // and instruction/MCP files are compared. A main ancestor maps into its approved rel set.
    for (let dir = dirname(root); ; dir = dirname(dir)) {
      for (const name of io.location(dir, loadedNames)) {
        const path = join(dir, name)
        // An ancestor .claude can contain W; proof skips W only in the main walk.
        if (!contained(path, root)) {
          visit(path, {}, new Set(), 0)
          continue
        }
        if (!contained(mainRoot, path)) throw new Error('ancestor tree contains checkout')
        if (!ancestorMainSet) continue // supplied by the resolver after the live M scan
        const prefix = relativeKey(mainRoot, path)
        for (const entry of ancestorMainSet.entries) {
          if (entry.ns === 'rel' && contained(join(mainRoot, prefix), join(mainRoot, entry.path))) {
            put(join(mainRoot, entry.path), entry.sha256, 'claude', 'anc', entry.linkTarget)
          }
        }
      }
      if (dirname(dir) === dir) break
    }
    io.verify()
  } catch { refused('scan_error') }
  const files = [...entries.values()].sort((a, b) => `${a.ns}:${a.path}`.localeCompare(`${b.ns}:${b.path}`, 'en'))
  return { copyPolicy, copySet: { digest: copySetDigest(files), entries: files }, copyRefusals, counts }
}

/** rel exact, anc against main rel, abs subset. No substring path matching. */
export function compareCopySet(actual, approved, { exact = false } = {}) {
  const expected = new Map(approved.entries.map((e) => [`${e.ns}:${e.path}`, e]))
  const seen = new Set()
  const differences = []
  for (const entry of actual.entries) {
    const key = `${entry.ns === 'anc' ? 'rel' : entry.ns}:${entry.path}`
    const want = expected.get(key)
    // An ancestor's file is main's own: it does not stand in for the worktree's copy.
    if (entry.ns !== 'anc') seen.add(key)
    if (!want) differences.push({ ns: entry.ns, path: entry.path, change: 'added' })
    else if (entry.sha256 !== want.sha256 || entry.linkTarget !== want.linkTarget) differences.push({ ns: entry.ns, path: entry.path, change: 'changed' })
  }
  for (const [key, entry] of expected) {
    if ((exact || entry.ns === 'rel') && !seen.has(key)) differences.push({ ns: entry.ns, path: entry.path, change: 'removed' })
  }
  return { files: differences.slice(0, 10), count: differences.length }
}
