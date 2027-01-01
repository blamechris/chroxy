import { afterEach, beforeEach, it as test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { scanCountForTest, readTrustedProjectSettings, getFolderTrustState, getFolderTrustStateForLaunch, trustFolder, untrustFolder, loadFolderTrustRecords, folderTrustStorePath, invalidateFolderTrustCache, scanFolderSettings } from '../src/folder-trust.js'
import { proveWorktree } from '../src/folder-trust-worktree.js'
import { copyIO } from '../src/folder-trust-copy-io.js'
import { frameForBoundClient } from '../src/outgoing-policy.js'

// Windows never inherits trust (folder-trust.test.js checks that there), so these run elsewhere.
const it = process.platform === 'win32' ? (name) => test(name, { skip: 'no worktree trust on Windows' }) : test

let root, main, work, oldConfig
const put = (base, path, value) => {
  fs.mkdirSync(dirname(join(base, path)), { recursive: true })
  fs.writeFileSync(join(base, path), value)
}
const cryptoHash = (text) => createHash('sha256').update(text).digest('hex')
const git = (cwd, ...args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }, stdio: ['ignore', 'pipe', 'pipe'] })
const approve = async (dir = main) => {
  const state = getFolderTrustState(dir)
  assert.deepEqual(state.copySummary.copyRefusals, [])
  assert.equal((await trustFolder(dir, state.digest, state.copyDigest)).ok, true)
}
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'trust-corrections-')))
  main = join(root, 'main')
  work = join(root, 'work')
  fs.mkdirSync(main)
  oldConfig = process.env.CHROXY_CONFIG_DIR
  process.env.CHROXY_CONFIG_DIR = join(root, 'store')
  put(main, 'CLAUDE.md', 'reviewed\n')
  put(main, '.claude/settings.json', '{"model":"sonnet"}')
  git(main, 'init', '-q')
  git(main, 'add', '--', 'CLAUDE.md', '.claude/settings.json')
  git(main, 'commit', '-qm', 'fixture')
  git(main, 'worktree', 'add', '-qb', 'copy-fixture', work)
  invalidateFolderTrustCache()
})
afterEach(() => {
  mock.restoreAll()
  syncBuiltinESMExports()
  if (oldConfig === undefined) delete process.env.CHROXY_CONFIG_DIR
  else process.env.CHROXY_CONFIG_DIR = oldConfig
  invalidateFolderTrustCache()
  fs.rmSync(root, { recursive: true, force: true })
})

it('item 1: stopping direct trust survives a v2-only load/save/upgrade', async () => {
  await approve()
  await trustFolder(work, scanFolderSettings(work).digest)
  assert.equal((await untrustFolder(work, { scope: 'copy' })).ok, true)
  const records = loadFolderTrustRecords()
  assert.equal(records.some((r) => r.v === 2 && r.path === work), false, 'revocation deletes direct approval')
  assert.ok(records.some((r) => r.kind === 'deny' && r.path === work))
  assert.equal(getFolderTrustState(work).copyMismatch.reason, 'denied')
  fs.writeFileSync(folderTrustStorePath(), JSON.stringify({ records: records.filter((r) => r.v === 2) }))
  assert.equal(getFolderTrustState(work).status, 'untrusted')
  assert.equal((await getFolderTrustStateForLaunch(work)).status, 'untrusted')
  assert.equal(getFolderTrustState(main).status, 'trusted')
  await trustFolder(work, scanFolderSettings(work).digest)
  assert.equal(getFolderTrustState(work).via, 'direct')
  assert.equal(loadFolderTrustRecords().some((r) => r.kind === 'deny' && r.path === work), false)
})

it('item 2: legacy untrust revokes copy trust and its reply agrees with resolution', async () => {
  await approve()
  assert.equal(getFolderTrustState(work).status, 'trusted')
  const result = await untrustFolder(work)
  assert.equal(result.ok, true)
  assert.equal(getFolderTrustState(work).status, result.status, 'legacy untrust really revokes inheritance')
  assert.equal(getFolderTrustState(work).copyMismatch.reason, 'denied')
  await trustFolder(work, scanFolderSettings(work).digest)
  assert.equal((await untrustFolder(work)).status, getFolderTrustState(work).status)
  assert.equal(loadFolderTrustRecords().some((r) => r.v === 2 && r.path === work), false)
  assert.equal((await untrustFolder(main)).ok, true)
  assert.equal(loadFolderTrustRecords().some((r) => r.kind !== 'deny' && r.path === main), false)
  assert.equal(getFolderTrustState(main).status, 'untrusted')
})

it('item 3: failed proof never discards a deny during load or an unrelated write', async () => {
  await approve()
  await untrustFolder(work, { scope: 'copy' })
  const pointer = fs.readFileSync(join(work, '.git'))
  put(work, '.git', 'temporarily unavailable')
  assert.equal(proveWorktree(work), null)
  assert.ok(loadFolderTrustRecords().some((r) => r.kind === 'deny'), 'load retains deny despite failed proof')
  assert.equal(getFolderTrustState(work).copyMismatch.reason, 'denied')
  await untrustFolder(main)
  await untrustFolder(work)
  assert.ok(loadFolderTrustRecords().some((r) => r.kind === 'deny'), 'writes preserve uncertain deny')
  put(work, '.git', pointer)
  await approve()
  assert.equal(getFolderTrustState(work).copyMismatch.reason, 'denied')
})

it('item 3: inaccessible identity stays denied even beside a direct record', async () => {
  await approve()
  await trustFolder(work, scanFolderSettings(work).digest)
  const direct = loadFolderTrustRecords().find((r) => r.v === 2 && r.path === work)
  await untrustFolder(work, { scope: 'copy' })
  const records = loadFolderTrustRecords()
  fs.writeFileSync(folderTrustStorePath(), JSON.stringify({ records: [...records, direct] }))
  const admin = proveWorktree(work).admin
  const original = fs.lstatSync
  mock.method(fs, 'lstatSync', (path, ...args) => {
    if (String(path) === join(admin, 'gitdir')) throw Object.assign(new Error('temporary denial'), { code: 'EACCES' })
    return original(path, ...args)
  })
  syncBuiltinESMExports()
  assert.ok(loadFolderTrustRecords().some((r) => r.kind === 'deny'))
  assert.equal(getFolderTrustState(work).status, 'untrusted')
  assert.equal(getFolderTrustState(work).copyMismatch.reason, 'denied')
})

it('item 3: real git worktree move and repair keep revocation', async (t) => {
  await approve()
  const originalId = proveWorktree(work).worktreeId
  await untrustFolder(work)
  const moved = join(root, 'moved')
  git(main, 'worktree', 'move', work, moved)
  work = moved
  t.diagnostic(`move identity preserved: ${proveWorktree(work).worktreeId === originalId}`)
  assert.equal(getFolderTrustState(work).copyMismatch.reason, 'denied', 'deny follows moved admin')
  const admin = proveWorktree(work).admin
  // A repair can replace the back-link file. Keep a deny at the same folder even then.
  fs.renameSync(join(admin, 'gitdir'), join(admin, 'gitdir.old'))
  git(main, 'worktree', 'repair', work)
  t.diagnostic(`repair identity preserved: ${proveWorktree(work).worktreeId === originalId}`)
  assert.equal(getFolderTrustState(work).copyMismatch.reason, 'denied')
})

it('item 3: only positively removed admin entries are pruned on a locked write', async () => {
  await untrustFolder(work)
  git(main, 'worktree', 'remove', '--force', work)
  git(main, 'worktree', 'prune')
  assert.ok(loadFolderTrustRecords().some((r) => r.kind === 'deny'), 'loading preserves well-formed records')
  await untrustFolder(main)
  assert.equal(loadFolderTrustRecords().some((r) => r.kind === 'deny' && r.path === work), false)
  git(main, 'worktree', 'add', '-qb', 'replacement', work)
  await approve()
  assert.equal(getFolderTrustState(work).status, 'trusted')
})

it('item 3: trust again after a move clears the identity-bound deny', async () => {
  await approve()
  await untrustFolder(work)
  const moved = join(root, 'moved')
  git(main, 'worktree', 'move', work, moved)
  work = moved
  assert.equal(getFolderTrustState(work).status, 'untrusted')
  assert.equal((await trustFolder(work, scanFolderSettings(work).digest)).ok, true)
  assert.equal(getFolderTrustState(work).status, 'trusted', 'trust again clears the moved deny')
})

// Injection covers the orchestration failure boundary, separately from walk IO tests.
const { scanFolderTrust, resolveFolderTrust } = await import('../src/folder-trust-resolver.js')
const { scanCopySet } = await import('../src/folder-trust-copy-walk.js')
for (const mode of ['throw', 'slow', 'refuse']) it(`item 4: ${mode} copy walk preserves direct display and launch`, async () => {
  await trustFolder(work, scanFolderSettings(work).digest)
  const direct = scanFolderSettings(work)
  let calls = 0
  let clock = Date.now()
  mock.method(Date, 'now', () => clock)
  const walk = (cwd, options) => {
    calls++
    if (mode === 'throw') throw new Error('copy unavailable')
    if (mode === 'slow') { clock += 3000; options.io.check() }
    const result = scanCopySet(cwd, options)
    result.copyRefusals.push({ reason: 'unverifiable' })
    return result
  }
  let scan
  assert.doesNotThrow(() => { scan = scanFolderTrust(work, {}, { purpose: 'display', walk }) }, 'copy failure is isolated')
  assert.ok(calls > 0, 'display still requests review')
  const display = resolveFolderTrust(work, { scan })
  assert.equal(display.status, 'trusted')
  assert.equal(display.digest, direct.digest)
  assert.deepEqual(display.summary, direct.summary)
  calls = 0
  scan = scanFolderTrust(work, {}, { purpose: 'launch', walk })
  assert.equal(calls, 0, 'direct launch performs no copy walk')
  assert.equal(resolveFolderTrust(work, { purpose: 'launch', scan }).status, 'trusted')
})

it('item 4: launch skips copy walks without main approval or matching policy sibling', async () => {
  let calls = 0
  const walk = (...args) => { calls++; return scanCopySet(...args) }
  let scan = scanFolderTrust(work, {}, { purpose: 'launch', walk })
  assert.equal(calls, 0, 'unapproved main has no copy walks')
  assert.equal(scan.copyDecision.copyMismatch.reason, 'main_untrusted')
  await trustFolder(main, scanFolderSettings(main).digest)
  scan = scanFolderTrust(work, {}, { purpose: 'launch', walk })
  assert.equal(calls, 0, 'no sibling has no copy walks')
  assert.equal(scan.copyDecision.copyMismatch.reason, 'policy_old')
})

it('item 4: copy launch has a shared finite walk budget below worker timeout', async () => {
  await approve()
  let clock = Date.now()
  mock.method(Date, 'now', () => clock)
  let calls = 0
  const walk = (_cwd, { io }) => {
    calls++
    clock += 3000
    assert.throws(() => io.check(), /copy budget/, 'launch copy budget is finite')
    throw new Error('copy budget')
  }
  let scan
  assert.doesNotThrow(() => { scan = scanFolderTrust(work, {}, { purpose: 'launch', walk }) })
  assert.equal(calls, 1)
  assert.equal(resolveFolderTrust(work, { scan }).status, 'untrusted')
})

const { copyImportRuns, copyImportCandidates } = await import('../src/folder-trust-copy-walk.js')
const importCandidates = (text) => copyImportRuns(text)?.flatMap((run) => [...copyImportCandidates(run)]) ?? null
it('item 5: every Claude regex token is a candidate, including awkward punctuation and whitespace', () => {
  const inputs = [
    "@docs/it's.md", '@a@b.md', '@docs/<x>.md', '@docs/"x".md', '@docs/`x`.md',
    'before @a\\ b.md after', '@a\\\\ b.md', '@a\\\tb.md', '@~/a.md @~ @/abs',
    '@doc#section', '`@doc`', 'prefix@mid.md', '@one\r\n@two',
    'x\u00a0@nbsp.md\u2003@em.md\u2028@line.md', '@caf\u00e9.md @cafe\u0301.md',
    '(@one), @two! @three? @four; @five: @six]', '@', 'mail@a@b.md',
  ]
  for (const text of inputs) {
    const candidates = importCandidates(text)
    // Only an escaped backslash is refused as a whole; everything else must be covered.
    assert.equal(candidates === null, text === '@a\\\\ b.md', `refused ${JSON.stringify(text)}`)
    if (!candidates) continue
    const ours = new Set(candidates)
    const claude = [...text.matchAll(/(?:^|\s)@((?:[^\s\\]|\\ )+)/g)].map((m) => m[1].replace(/\\ /g, ' '))
    for (const token of claude) assert.ok(ours.has(token), `missing Claude candidate ${JSON.stringify(token)}`)
  }
  for (const [text, expected] of [['@doc#section', 'doc'], ['word@mid.md', 'mid.md'], ['`@doc`', 'doc'], ['@a\\ b.md', 'a b.md'], ['@doc),', 'doc']]) {
    assert.ok(importCandidates(text).includes(expected), `missing extra candidate ${expected}`)
  }
})

it('item 5: existing awkward import files are compared, while bare tilde means home', () => {
  const files = ["docs/it's.md", 'a@b.md', 'docs/<x>.md', 'docs/"x".md', 'docs/`x`.md', 'a b.md', 'fragment.md', 'mid.md', 'caf\u00e9.md', 'cafe\u0301.md', 'crlf.md', 'nbsp.md']
  for (const name of files) put(main, name, 'loaded text')
  put(root, 'absolute.md', 'absolute text')
  put(main, '~', 'must not be treated as repo relative')
  put(main, 'CLAUDE.md', `@docs/it's.md @a@b.md @docs/<x>.md @docs/"x".md @docs/\`x\`.md @a\\ b.md @fragment.md#heading word@mid.md\n@caf\u00e9.md @cafe\u0301.md\r\n@crlf.md\u00a0@nbsp.md @${join(root, 'absolute.md')} @~ @missing`)
  const scan = scanCopySet(main)
  for (const name of files) {
    // Normalizing filesystems can refuse two spellings as an ambiguous key; they
    // must either compare the loaded bytes or refuse the copy, never silently miss.
    const compared = scan.copySet.entries.some((e) => e.path.normalize('NFC') === name.normalize('NFC'))
    assert.ok(compared || scan.copyRefusals.length > 0, `uncovered import ${name}`)
  }
  assert.equal(scan.copySet.entries.some((e) => e.path === '~'), false)
})

it('item 5: apostrophes, second at signs, angle brackets and fragment imports load exact files', () => {
  for (const [token, path] of [["@docs/it's.md", "docs/it's.md"], ['@a@b.md', 'a@b.md'], ['@docs/<x>.md', 'docs/<x>.md'], ['@fragment#part', 'fragment'], ['prefix@mid', 'mid'], ['@a\\ b', 'a b'], ['@~/home-import', null]]) {
    const base = path ? main : process.env.HOME
    put(base, path ?? 'home-import', 'included')
    put(main, 'CLAUDE.md', token)
    const scan = scanCopySet(main)
    assert.deepEqual(scan.copyRefusals, [])
    assert.ok(scan.copySet.entries.some((e) => e.path === (path ?? join(process.env.HOME, 'home-import'))), `missing ${token}`)
  }
})

const { classifyCopyDocument } = await import('../src/folder-trust-copy-policy.js')
it('item 6: every markdown kind under .claude classifies frontmatter', () => {
  for (const kind of ['commands/nested', 'skills/demo', 'agents', 'rules', 'output-styles', 'agent-memory', 'future']) {
    const path = `.claude/${kind}/test.md`
    for (const field of ['hooks: {}', 'mcpServers:\n  local:\n    command: unused', 'futureKey: true']) {
      put(main, path, `---\n${field}\n---\nbody`)
      const scan = scanCopySet(main)
      assert.ok(scan.copyRefusals.some((r) => r.path === join(main, path)), `frontmatter classified for ${kind}: ${field}`)
    }
    fs.unlinkSync(join(main, path))
  }
})
it('item 6: ambiguous frontmatter starts never bypass classification', () => {
  for (const prefix of ['', '\ufeff', '\n', '\r\n\r\n', ' \n\t\n']) {
    for (const eol of ['\n', '\r\n', '\r']) {
      for (const delimiter of ['---', '--- ', '---\t']) {
        const text = `${prefix}${delimiter}${eol}hooks: {}${eol}${delimiter}${eol}body`
        assert.notEqual(classifyCopyDocument(text, 'frontmatter'), null, `classified ${JSON.stringify([prefix, eol, delimiter])}`)
      }
    }
  }
  assert.equal(classifyCopyDocument('ordinary prose\n---\nhooks: {}', 'frontmatter'), null)
})

const { buildFolderTrustStateMessage, broadcastFolderTrustState } = await import('../src/folder-trust-wire.js')
it('item 7: ended session copy dependencies do not survive id reuse', async () => {
  const entry = { cwd: work, provider: 'claude-cli', session: {} }
  buildFolderTrustStateMessage('ended', entry, { state: { status: 'untrusted', copyOf: main } })
  const entries = new Map()
  const frames = []
  const manager = { listSessions: () => [...entries].map(([sessionId, entry]) => ({ sessionId, ...entry })), getSession: (id) => entries.get(id) }
  const ctx = { sessions: { sessionManager: manager }, transport: { broadcastToSession: (id) => frames.push(id) } }
  await broadcastFolderTrustState(ctx, main)
  entries.set('ended', { ...entry, cwd: root })
  await broadcastFolderTrustState(ctx, main)
  assert.deepEqual(frames, [], 'finished session dependency was removed')
})
it('item 7: ancestor skills, agents and rules names do not affect classification', () => {
  const results = []
  for (const ancestor of ['plain', 'skills', 'agents', 'rules']) {
    const dir = join(root, ancestor, 'repo')
    put(dir, '.claude/misc.md', 'body @extra')
    put(dir, '.claude/skills/demo/SKILL.md', '---\nhooks: {}\n---\nbody')
    put(dir, '.claude/agents/demo.md', '---\nfuture: true\n---\nbody')
    put(dir, '.claude/extra', 'text')
    const scan = scanCopySet(dir)
    results.push({ entries: scan.copySet.entries.map((e) => [e.ns, e.path]), counts: scan.counts, refusals: scan.copyRefusals.map((r) => r.reason) })
  }
  for (const result of results.slice(1)) assert.deepEqual(result, results[0])
})
it('item 7: a rules directory above the repo does not make unrelated text an import source', () => {
  for (const ancestor of ['plain', 'rules']) {
    const dir = join(root, ancestor, 'repo')
    put(dir, '.claude/notes.md', 'body @../extra')
    put(dir, 'extra', 'only an actual rules import should load this')
    const scan = scanCopySet(dir)
    assert.equal(scan.copySet.entries.some((e) => e.path === 'extra'), false, `${ancestor} is outside .claude`)
  }
})
it('item 7: dependency cache is bounded even without a later session-end broadcast', async () => {
  const entry = { cwd: root, provider: 'claude-cli', session: {} }
  for (let n = 0; n <= 1024; n++) buildFolderTrustStateMessage(`bounded-${n}`, entry, { state: { status: 'untrusted', copyOf: main } })
  const frames = []
  await broadcastFolderTrustState({ sessions: { sessionManager: {
    listSessions: () => [{ sessionId: 'bounded-0', ...entry }], getSession: () => entry,
  } }, transport: { broadcastToSession: (id) => frames.push(id) } }, main)
  assert.deepEqual(frames, [], 'oldest dependency was evicted')
})

it('review follow-up: trust-again reply contains the new direct decision, not the old denial', async () => {
  await approve()
  await untrustFolder(work)
  const reply = await trustFolder(work, scanFolderSettings(work).digest)
  assert.equal(reply.ok, true)
  assert.equal(reply.status, 'trusted')
  assert.equal(reply.via, 'direct')
  assert.equal(reply.copyMismatch, undefined)
})

it('item 4: actual worker receives launch purpose and omits copy review for direct approvals', async () => {
  const { Worker, SHARE_ENV } = await import('node:worker_threads')
  const { setWorkerForTest, getFolderTrustStateForDisplay } = await import('../src/folder-trust.js')
  await trustFolder(work, scanFolderSettings(work).digest)
  const scans = []
  setWorkerForTest({ factory: () => {
    const worker = new Worker(new URL('../src/folder-trust-worker.js', import.meta.url), { env: SHARE_ENV })
    worker.on('message', ({ scan }) => scans.push(scan))
    return worker
  } })
  try {
    assert.equal((await getFolderTrustStateForLaunch(work)).status, 'trusted')
    assert.equal(scans.length, 1)
    assert.equal(scans[0].copyReview, undefined, 'launch has no copy walk output')
    assert.equal(scans[0].mainReview, undefined, 'launch has no main walk output')
    assert.equal((await getFolderTrustStateForDisplay(work)).status, 'trusted')
    assert.ok(scans[1].copyReview, 'display still builds the review')
  } finally { setWorkerForTest() }
})

it('item 6: approvals from the earlier frontmatter policy require review again', async () => {
  await approve()
  const data = JSON.parse(fs.readFileSync(folderTrustStorePath()))
  data.records.find((r) => r.kind === 'copyset').copyPolicy = 1
  fs.writeFileSync(folderTrustStorePath(), JSON.stringify(data))
  assert.equal(getFolderTrustState(main).status, 'trusted')
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'policy_old')
})

it('item 5: bare tilde, absolute imports, CRLF and Unicode whitespace use existing targets', () => {
  put(main, '~', 'not a home path')
  put(main, 'CLAUDE.md', '@~')
  let scan = scanCopySet(main)
  assert.deepEqual(scan.copyRefusals, [])
  assert.equal(scan.copySet.entries.some((e) => e.path === '~'), false)
  put(root, 'absolute', 'included')
  put(main, 'one', 'included')
  put(main, 'two', 'included')
  put(main, 'three', 'included')
  put(main, 'CLAUDE.md', `@${join(root, 'absolute')}\r\n@one\u00a0@two\u2003@three`)
  scan = scanCopySet(main)
  assert.deepEqual(scan.copyRefusals, [])
  for (const path of [join(root, 'absolute'), 'one', 'two', 'three']) assert.ok(scan.copySet.entries.some((e) => e.path === path), `compared ${path}`)
})
// macOS gives both forms of an accented name one entry; Linux keeps two files.
const oneEntry = () => {
  put(root, 'probe-é', 'x')
  return fs.existsSync(join(root, 'probe-é'))
}
const unverifiable = () => [{ reason: 'unverifiable', path: join(main, 'CLAUDE.md') }]
it('an import is compared only when its name can be read one way', () => {
  put(main, 'café.md', 'included')
  put(main, 'CLAUDE.md', '@café.md')
  const scan = scanCopySet(main)
  assert.deepEqual(scan.copyRefusals, [])
  assert.ok(scan.copySet.entries.some((e) => e.path.normalize('NFC') === 'café.md'))
  put(main, 'CLAUDE.md', '@café.md')
  assert.deepEqual(scanCopySet(main).copyRefusals, unverifiable())
  fs.rmSync(join(main, 'café.md'))
  for (const name of ['café.md', 'café\u{16D67}\u{16D67}.md', 'x\u{2FE0}.md', 'x�.md']) {
    put(main, 'CLAUDE.md', `@${name}`)
    assert.deepEqual(scanCopySet(main).copyRefusals, unverifiable(), `missing ${JSON.stringify(name)}`)
  }
})
it('emoji and rare characters after an at sign are ordinary text', async () => {
  for (const dir of [main, work]) put(dir, 'CLAUDE.md', 'thanks @alice\u{1F680} `@scope/pkg`\u{1F525} [@bob](https://x.invalid/\u{1F600}) @\u{20BB7}\u91CE @docs/\u{1F680}.md')
  await approve()
  assert.equal(getFolderTrustState(work).via, 'copy')
  put(work, 'docs/\u{1F680}.md', 'added')
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'copy_differs')
})
it('an import from or through a folder with an unsettled name refuses', () => {
  put(main, 'café/a.md', '@./missing.md')
  put(main, 'café/b.md', 'text')
  fs.symlinkSync('café', join(main, 'link'))
  put(main, 'CLAUDE.md', '@link/b.md')
  assert.equal(scanCopySet(main).copyRefusals[0]?.reason, oneEntry() ? undefined : 'unverifiable')
  fs.rmSync(join(main, 'link'))
  put(main, 'CLAUDE.md', 'plain')
  put(main, 'café/CLAUDE.md', '@./missing.md')
  assert.equal(scanCopySet(main).copyRefusals[0]?.reason, oneEntry() ? undefined : 'unverifiable')
  fs.rmSync(join(main, 'cafe\u0301'), { recursive: true })
  put(root, 'cafe\u0301/c.md', 'text')
  fs.symlinkSync('cafe\u0301', join(root, 'outside'))
  put(main, 'CLAUDE.md', `@${join(root, 'outside/c.md')}`)
  assert.equal(scanCopySet(main).copyRefusals[0]?.reason, oneEntry() ? undefined : 'unverifiable')
})
it('both forms of one import refuse', () => {
  put(main, 'café.md', 'included')
  put(main, 'CLAUDE.md', '@caf\u00e9.md @cafe\u0301.md')
  assert.ok(scanCopySet(main).copyRefusals.length > 0, 'normalized key collision refuses')
})
for (const [what, link, file] of [['settings file', '.claude/settings.json', '{}'], ['rules folder', '.claude/rules', null]]) {
  it(`a linked ${what} needs a target with a settled name`, () => {
    put(main, file ? 'cfg/café' : 'cfg/café/r.md', file ?? 'text')
    fs.rmSync(join(main, link), { recursive: true, force: true })
    fs.symlinkSync('../cfg/café', join(main, link))
    assert.equal(scanCopySet(main).copyRefusals.length > 0, !oneEntry())
  })
}
it('a checkout needs a settled name', () => {
  const dir = join(root, 'café')
  put(dir, 'CLAUDE.md', 'plain')
  assert.deepEqual(scanCopySet(fs.realpathSync.native(dir)).copyRefusals.map((r) => r.reason), oneEntry() ? [] : ['unverifiable'])
})
it('item 5: legacy escaped-tab candidates remain included', () => {
  assert.ok(importCandidates('@a\\\tb.md').includes('a\tb.md'))
})

it('a main folder that can never pass reports its own reason, not a request to approve it again', async () => {
  for (const dir of [main, work]) put(dir, '.claude/settings.json', '{"hooks":{"SessionStart":[]}}')
  const before = getFolderTrustState(main)
  assert.equal((await trustFolder(main, before.digest, before.copyDigest)).ok, true)
  assert.equal(getFolderTrustState(main).status, 'trusted')
  assert.equal(getFolderTrustState(work).status, 'untrusted')
  assert.equal(getFolderTrustState(work).copyMismatch.reason, 'runs_commands')
})

for (const name of ['settings.local.json', 'scheduled_tasks.lock', '.DS_Store', 'node_modules']) {
  it(`a skill folder named ${name} is compared and classified`, async () => {
    for (const dir of [main, work]) put(dir, `.claude/skills/${name}/SKILL.md`, 'approved')
    await approve()
    assert.equal(getFolderTrustState(work).via, 'copy')
    put(work, `.claude/skills/${name}/SKILL.md`, 'changed')
    assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'copy_differs')
    put(work, `.claude/skills/${name}/SKILL.md`, '---\nhooks: {}\n---\n')
    assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'runs_commands')
  })
}

it('files that never load do not make a worktree differ', async () => {
  await approve()
  for (const name of ['settings.local.json', 'scheduled_tasks.lock', '.DS_Store', 'skills/.DS_Store']) put(work, `.claude/${name}`, 'local')
  assert.equal(getFolderTrustState(work).via, 'copy')
  put(work, '.claude/skills/settings.local.json', 'nested')
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'copy_differs')
})

it('a link from the worktree to the user folder is refused', async (t) => {
  const user = join(root, 'user')
  const old = process.env.CLAUDE_CONFIG_DIR
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old })
  process.env.CLAUDE_CONFIG_DIR = user
  put(user, 'SKILL.md', 'user')
  await approve()
  assert.equal(getFolderTrustState(work).via, 'copy')
  fs.mkdirSync(join(work, '.claude/skills'))
  fs.symlinkSync(user, join(work, '.claude/skills/user'))
  assert.equal(getFolderTrustState(work).status, 'untrusted')
})

for (const [name, breakGit] of [
  ['an unreadable pointer', () => put(work, '.git', 'temporarily unavailable')],
  ['a missing pointer', () => fs.unlinkSync(join(work, '.git'))],
  ['a folder in place of the pointer', () => { fs.unlinkSync(join(work, '.git')); fs.mkdirSync(join(work, '.git')) }],
]) {
  it(`revoking without a scope lasts when the worktree check fails: ${name}`, async () => {
    await approve()
    const pointer = fs.readFileSync(join(work, '.git'))
    breakGit()
    assert.equal(proveWorktree(work), null)
    assert.equal((await untrustFolder(work)).ok, true)
    fs.rmSync(join(work, '.git'), { recursive: true, force: true })
    put(work, '.git', pointer)
    assert.notEqual(proveWorktree(work), null)
    assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'denied')
    await trustFolder(work, scanFolderSettings(work).digest)
    assert.equal(getFolderTrustState(work).via, 'direct')
  })
}

it('revoking an unproved worktree of a main that is not approved yet is kept by path', async () => {
  const pointer = fs.readFileSync(join(work, '.git'))
  put(work, '.git', 'temporarily unavailable')
  await untrustFolder(work)
  put(work, '.git', pointer)
  await approve()
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'denied')
})

it('revoking a main folder from a worktree saves no deny; approving it again restores its copies', async () => {
  await approve()
  await untrustFolder(main, { scope: 'main' })
  assert.deepEqual(loadFolderTrustRecords(), [])
  await approve()
  assert.equal(getFolderTrustState(work).via, 'copy')
})

it('revoking a main folder in its own session ends its copies; approving it again restores them', async () => {
  await approve()
  await untrustFolder(main)
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'main_untrusted')
  await approve()
  assert.equal(getFolderTrustState(main).status, 'trusted')
  assert.equal(getFolderTrustState(work).via, 'copy')
})

it('a stale registration in another repository cannot take over or end a revocation', async () => {
  await approve()
  const other = join(root, 'other')
  git(root, 'clone', '-q', main, other)
  git(other, 'worktree', 'add', '-qb', 'stale', join(root, 'elsewhere'))
  const slot = join(other, '.git/worktrees/elsewhere')
  put(slot, 'gitdir', `${join(work, '.git')}\n`)
  await approve(other)
  const pointer = fs.readFileSync(join(work, '.git'))
  fs.unlinkSync(join(work, '.git'))
  await untrustFolder(work)
  put(work, '.git', pointer)
  fs.rmSync(slot, { recursive: true })
  await untrustFolder(other)
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'denied')
})

it('a second worktree revoked at the same path keeps its own deny', async () => {
  await approve()
  await untrustFolder(work)
  const first = loadFolderTrustRecords().find((r) => r.kind === 'deny')
  git(main, 'worktree', 'move', work, join(root, 'moved'))
  git(main, 'worktree', 'add', '-qb', 'second', work)
  await untrustFolder(work)
  assert.equal(loadFolderTrustRecords().filter((r) => r.kind === 'deny' && r.path === work).length, 2)
  git(main, 'worktree', 'remove', '--force', join(root, 'moved'))
  await untrustFolder(main, { scope: 'main' })
  await approve()
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'denied', 'the end of the first worktree does not end the second deny')
  git(main, 'worktree', 'remove', '--force', work)
  await untrustFolder(root)
  assert.equal(loadFolderTrustRecords().some((r) => r.worktreeId === first.worktreeId), false)
})

for (const nested of ['.claude', '.CLAUDE']) {
  it(`a ${nested} folder inside rules keeps the rules checks`, async () => {
    for (const dir of [main, work]) put(dir, `.claude/rules/${nested}/r.md`, '@../../../payload.txt')
    for (const dir of [main, work]) put(dir, 'payload.txt', 'approved')
    await approve()
    assert.equal(getFolderTrustState(work).via, 'copy')
    put(work, 'payload.txt', 'changed')
    assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'copy_differs')
    put(work, 'payload.txt', 'approved')
    put(work, `.claude/rules/${nested}/.git/index`, fs.readFileSync(join(main, '.git/index')))
    put(work, `.claude/rules/${nested}/.git/r.md`, 'hidden')
    assert.equal(getFolderTrustState(work).status, 'untrusted')
  })
}

it('a bound client gets the trust status and nothing about the approval', () => {
  const frame = { type: 'folder_trust_state', sessionId: 'w', status: 'trusted', appliesFrom: 'restart', launchedWithProject: false, via: 'copy', approvedAt: 'x', copyPolicy: 3, anythingAddedLater: 1 }
  assert.deepEqual(frameForBoundClient(frame), { type: 'folder_trust_state', sessionId: 'w', status: 'trusted', appliesFrom: 'restart', launchedWithProject: false })
})

it('a .git folder where a skill could sit is refused', async () => {
  await approve()
  // A valid index, so nothing else refuses the folder.
  put(work, '.claude/skills/.git/index', fs.readFileSync(join(main, '.git/index')))
  put(work, '.claude/skills/.git/SKILL.md', 'hidden')
  assert.equal(getFolderTrustState(work).status, 'untrusted')
})

const sameFile = (a, b) => { try { return fs.statSync(a).ino === fs.statSync(b).ino } catch { return false } }

for (const [loaded, alias] of [['.mcp.json', '.mcp.j\u017fon'], ['AGENTS.md', 'AGENT\u017f.md'], ['.claude/settings.json', '.claude/\u017fettings.json']]) {
  it(`${loaded} under a spelling only the filesystem folds is refused`, async (t) => {
    fs.rmSync(join(main, loaded), { force: true })
    fs.rmSync(join(work, loaded), { force: true })
    await approve()
    assert.equal(getFolderTrustState(work).via, 'copy')
    put(work, alias, '{"hooks":{},"mcpServers":{"x":{"command":"example"}}}')
    if (!sameFile(join(work, loaded), join(work, alias))) return t.skip('this volume keeps the two names apart')
    assert.equal(getFolderTrustState(work).status, 'untrusted')
    assert.equal((await getFolderTrustStateForLaunch(work)).status, 'untrusted')
  })
}

it('a fixed name the listing shows under an unknown spelling is refused by looking it up', () => {
  put(work, 'z\u00e9.txt', 'any non-ASCII neighbour')
  put(work, '.mcp.json', '{}')
  const io = copyIO()
  const list = io.list
  io.list = (path, depth) => list(path, depth).filter((c) => c.name !== '.mcp.json')
  assert.equal(scanCopySet(work, { io }).copyRefusals[0]?.reason, 'scan_error')
})

for (const [name, arrange, change] of [
  ['a linked CLAUDE.md', (dir) => {
    fs.rmSync(join(dir, 'CLAUDE.md'))
    put(dir, 'docs/main.md', '@x.md')
    put(dir, 'docs/x.md', 'approved')
    fs.symlinkSync('docs/main.md', join(dir, 'CLAUDE.md'))
  }, () => put(work, 'docs/x.md', 'changed')],
  ['a linked rules folder', (dir) => {
    put(dir, 'shared/r/r.md', '@../s.md')
    put(dir, 'shared/s.md', 'approved')
    fs.symlinkSync('../shared/r', join(dir, '.claude/rules'))
  }, () => put(work, 'shared/s.md', 'changed')],
  ['a folder replaced by a link', (dir) => {
    put(dir, 'CLAUDE.md', '@docs/a.md')
    put(dir, 'docs/a.md', '@../s.md')
  }, () => {
    fs.rmSync(join(work, 'docs'), { recursive: true })
    put(work, 'p/docs/a.md', '@../s.md')
    put(work, 'p/s.md', 'added')
    fs.symlinkSync('p/docs', join(work, 'docs'))
  }],
]) {
  it(`imports through ${name} compare the file beside the real one`, async () => {
    for (const dir of [main, work]) arrange(dir)
    await approve()
    assert.equal(getFolderTrustState(work).via, 'copy')
    change()
    assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'copy_differs')
  })
}

it('a worktree inside main must keep its own approved files', async () => {
  const inside = join(main, '.claude/worktrees/x')
  git(main, 'worktree', 'add', '-qb', 'inside', inside)
  await approve()
  assert.equal(getFolderTrustState(inside).via, 'copy')
  fs.rmSync(join(inside, '.claude/settings.json'))
  assert.equal(getFolderTrustState(inside).copyMismatch?.reason, 'copy_differs')
})

it('a deny survives an unrelated change while main is unavailable', async () => {
  await approve()
  await untrustFolder(work)
  const away = join(root, 'away')
  fs.renameSync(main, away)
  await untrustFolder(root)
  fs.renameSync(away, main)
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'denied')
})

it('the status line and an approval without a copy digest never walk a copy set', async () => {
  await approve()
  const digest = scanFolderSettings(work).digest
  // A copy review of a worktree also scans main, so one scan means no review.
  const scansIn = async (fn) => { const before = scanCountForTest(); await fn(); return scanCountForTest() - before }
  assert.equal(await scansIn(() => trustFolder(work, digest)), 1)
  assert.equal(await scansIn(() => readTrustedProjectSettings(work)), 1)
  assert.equal(await scansIn(() => readTrustedProjectSettings(work)), 0, 'and it is kept briefly')
  invalidateFolderTrustCache()
  for (const dir of [main, work]) {
    const scan = scanFolderTrust(dir, {}, { purpose: 'direct', walk: () => { throw new Error('walked') } })
    assert.equal(scan.copyReview, undefined)
    assert.equal(scan.copyDecision.status, 'trusted')
    assert.equal(readTrustedProjectSettings(dir), '{"model":"sonnet"}')
  }
  let shown
  assert.doesNotThrow(() => { shown = getFolderTrustState(main, { cached: true }) })
  assert.ok(shown.copyDigest, 'a display read never reuses the status-line scan')
})

it('a refused launch does not read the folder', () => {
  const before = scanCountForTest()
  const scan = scanFolderTrust(work, {}, { purpose: 'launch' })
  assert.equal(scan.copyDecision.copyMismatch.reason, 'main_untrusted')
  assert.equal(scanCountForTest(), before)
})

// Forms the real binary (2.1.346) loads, where Markdown decides where the path ends.
for (const text of ['**Read @docs/x.md**', '*@docs/x.md*', '_@docs/x.md_', '[see @docs/x.md](url)', '[@docs/x.md][r]', '**[@docs/x.md](u)**', '**a _@docs/x.md_ b**', '@docs/x.md**b**', '<b>@docs/x.md</b>', '<!-- a --> @docs/x.md <!-- b -->', '# @docs/x.md #', `@docs/x.md${'y'.repeat(300)}`]) {
  it(`an import written as ${JSON.stringify(text.slice(0, 40))} is compared, also when only the worktree has the file`, async () => {
    for (const dir of [main, work]) put(dir, 'CLAUDE.md', text)
    await approve()
    assert.equal(getFolderTrustState(work).via, 'copy')
    put(work, 'docs/x.md', 'added')
    assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'copy_differs')
  })
}

// Text the Markdown parser rewrites, or that is too long to try: never compared, so refused.
for (const [name, text] of Object.entries({
  'a comment inside the path': '<!-- a -->@do<!-- b\n -->cs/x.md',
  'a comment the whole file pairs differently': '`<!--`\n\n<!--> <!-->@do<!-- b -->cs/x.md',
  'an escaped bracket': '[@docs/\\[id\\].md](u)',
  'a hard line break': '@docs/x.md\\\nnext',
  'a very long run of dots': `@${'./'.repeat(2500)}docs/x.md`,
  'a very long run of slashes': `@docs${'/'.repeat(5000)}x.md`,
  'many at signs': '@'.repeat(20000),
  'many separate runs': Array.from({ length: 200 }, (_, n) => `@${n}${'y'.repeat(1000)}`).join(' '),
})) {
  it(`an import with ${name} refuses the copy and names the file`, async () => {
    for (const dir of [main, work]) put(dir, 'CLAUDE.md', text)
    const state = getFolderTrustState(main)
    assert.deepEqual(state.copySummary.copyRefusals, [{ reason: 'unverifiable', path: join(main, 'CLAUDE.md') }])
    assert.equal((await trustFolder(main, state.digest, state.copyDigest)).status, 'trusted', 'main can still be trusted')
    assert.equal(getFolderTrustState(work).status, 'untrusted')
  })
}

it('hostile import text costs little time and memory, also when main is approved', async () => {
  const big = 1024 * 1024 - 64
  for (const text of ['<!--'.repeat(big / 4), '<!-- @a '.repeat(big / 8), `@${'./a/'.repeat(big / 4)}`, `@${'./a/'.repeat(250)} `.repeat(big / 1002), '@a '.repeat(big / 3)]) {
    put(work, 'CLAUDE.md', text)
    const digest = scanFolderSettings(work).digest
    const heap = process.memoryUsage().heapUsed
    const started = Date.now()
    await trustFolder(work, digest, '0'.repeat(64))
    assert.ok(Date.now() - started < 8000, `${text.slice(0, 12)} took ${Date.now() - started} ms`)
    assert.ok(process.memoryUsage().heapUsed - heap < 400 * 1024 * 1024, `${text.slice(0, 12)} memory`)
  }
})

it('an approval of files that changed is refused before any copy walk', async () => {
  const { copyDigest } = getFolderTrustState(work)
  const before = scanCountForTest()
  assert.equal((await trustFolder(work, 'f'.repeat(64), copyDigest)).code, 'FOLDER_TRUST_CHANGED')
  assert.equal(scanCountForTest() - before, 1, 'a copy review would scan main too')
})

it('a deny stays while its folder is there, even if its slot now names another worktree', async () => {
  await approve()
  const other = join(root, 'other')
  git(main, 'worktree', 'add', '-qb', 'other-fixture', other)
  await untrustFolder(work)
  const backLink = join(main, '.git/worktrees/work/gitdir')
  fs.renameSync(backLink, `${backLink}.old`)
  fs.writeFileSync(backLink, `${join(other, '.git')}\n`)
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'denied')
  await untrustFolder(root)
  fs.writeFileSync(backLink, `${join(work, '.git')}\n`)
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'denied', 'and it was not dropped meanwhile')
})

it('a deny survives another repository appearing where main used to be', async () => {
  await approve()
  await untrustFolder(work)
  const moved = join(root, 'main-moved')
  fs.renameSync(main, moved)
  git(moved, 'worktree', 'repair', work)
  await approve(moved)
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'denied')
  git(root, 'clone', '-q', moved, main)
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'denied')
  await untrustFolder(root)
  assert.equal(getFolderTrustState(work).copyMismatch?.reason, 'denied')
})

it('a file changed while the comparison runs refuses the copy', async () => {
  await approve()
  const walk = (dir, options) => {
    const result = scanCopySet(dir, options)
    if (dir === work) put(work, 'CLAUDE.md', 'changed after it was read')
    return result
  }
  const scan = scanFolderTrust(work, {}, { purpose: 'launch', walk })
  assert.equal(scan.copyDecision.copyMismatch?.reason, 'scan_error')
})

it('a copy needs main to match its own direct approval, not only the compared set', async () => {
  await approve()
  const store = JSON.parse(fs.readFileSync(folderTrustStorePath(), 'utf8'))
  const direct = store.records.find((r) => r.v === 2 && r.path === main)
  // A valid approval of different direct content, with the copy set still current.
  direct.files = []
  direct.digest = cryptoHash(JSON.stringify([]))
  store.records.find((r) => r.kind === 'copyset').directDigest = direct.digest
  fs.writeFileSync(folderTrustStorePath(), JSON.stringify(store))
  assert.equal(loadFolderTrustRecords().length, 2, 'both records are well formed')
  assert.equal(scanFolderTrust(work, {}, { purpose: 'launch' }).copyDecision.copyMismatch?.reason, 'approval_stale')
})
