import { afterEach, beforeEach, describe, it as test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, dirname, relative } from 'node:path'
import { getFolderTrustState, getFolderTrustStateForLaunch, trustFolder, untrustFolder, loadFolderTrustRecords, folderTrustStorePath, invalidateFolderTrustCache, readTrustedProjectSettings, scanCountForTest, scanFolderSettings, setWorkerForTest, workerScanCountForTest, setLockFenceHookForTest, scanFolderTrust } from '../src/folder-trust.js'
import { projectSettingsDecidedWithoutScan, projectSettingsAllowedAsync } from '../src/claude-setting-sources.js'
import { proveWorktree } from '../src/folder-trust-worktree.js'
import { scanCopySet } from '../src/folder-trust-copy-walk.js'
import { parseCopyIndex } from '../src/folder-trust-index.js'
import { buildFolderTrustStateMessage, broadcastFolderTrustState } from '../src/folder-trust-wire.js'
import { folderTrustHandlers } from '../src/handlers/folder-trust-handlers.js'
import { frameForBoundClient } from '../src/outgoing-policy.js'
import { resolveFolderTrust } from '../src/folder-trust-resolver.js'
import { CliSession } from '../src/cli-session.js'
import { SdkSession } from '../src/sdk-session.js'
import { ClaudeTuiSession } from '../src/claude-tui-session.js'
import { WebTaskManager } from '../src/web-task-manager.js'
import { copyIO } from '../src/folder-trust-copy-io.js'
import { classifyCopyDocument, COPY_LOAD_SURFACES, copyPolicy } from '../src/folder-trust-copy-policy.js'

// Windows never inherits trust (folder-trust.test.js checks that there), so these run elsewhere.
const it = process.platform === 'win32' ? (name) => test(name, { skip: 'no worktree trust on Windows' }) : test

let root, main, work, oldConfig
const put = (base, path, value) => { fs.mkdirSync(dirname(join(base, path)), { recursive: true })
fs.writeFileSync(join(base, path), value) }
const git = (cwd, ...args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }, stdio: ['ignore', 'pipe', 'pipe'] })
const approve = async (dir = main) => {
  const state = getFolderTrustState(dir)
  assert.deepEqual(state.copySummary.copyRefusals, [], 'fixture is copy eligible')
  assert.equal((await trustFolder(dir, state.digest, state.copyDigest)).ok, true)
}
const state = () => getFolderTrustState(work)
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'copy-trust-')))
  main = join(root, 'main')
  work = join(root, 'work')
  fs.mkdirSync(main)
  oldConfig = process.env.CHROXY_CONFIG_DIR
  process.env.CHROXY_CONFIG_DIR = join(root, 'store')
  put(main, 'CLAUDE.md', 'reviewed instructions\n')
  put(main, '.claude/settings.json', '{"model":"sonnet"}')
  put(main, '.claude/skills/demo/SKILL.md', '---\nname: demo\ndescription: example\n---\nReviewed skill\n')
  git(main, 'init', '-q')
  git(main, 'add', '--', 'CLAUDE.md', '.claude/settings.json', '.claude/skills/demo/SKILL.md')
  git(main, 'commit', '-qm', 'fixture')
  git(main, 'worktree', 'add', '-qb', 'copy-fixture', work)
  invalidateFolderTrustCache()
})
afterEach(() => {
  mock.restoreAll()
  syncBuiltinESMExports()
  setWorkerForTest()
  setLockFenceHookForTest()
  process.env.CHROXY_CONFIG_DIR = oldConfig
  invalidateFolderTrustCache()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('copy proof and resolution', () => {
  it('matching real worktree is trusted at launch and never for web tasks', async () => {
    assert.equal(proveWorktree(work)?.main, main)
    assert.equal(projectSettingsDecidedWithoutScan(work), null)
    assert.equal(projectSettingsDecidedWithoutScan(root), false)
    await approve()
    assert.equal(state().via, 'copy')
    assert.equal(state().status, 'trusted')
    assert.equal((await getFolderTrustStateForLaunch(work)).status, 'trusted')
    assert.equal(await projectSettingsAllowedAsync(work), true)
    assert.equal(await projectSettingsAllowedAsync(work, { allowCopy: false }), false)
  })
  it('scan spawns no process even with fsmonitor config', async () => {
    git(main, 'config', 'core.fsmonitor', 'never-run-this-hook')
    await approve()
    for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) mock.method(cp, name, () => { assert.fail(`scan spawned ${name}`) })
    syncBuiltinESMExports()
    assert.equal(state().status, 'trusted')
  })
  it('relative gitdir, commondir and backlink work', () => {
    const proof = proveWorktree(work)
    put(work, '.git', `gitdir: ${relative(work, proof.admin)}\n`)
    put(proof.admin, 'commondir', relative(proof.admin, join(main, '.git')) + '\n')
    put(proof.admin, 'gitdir', relative(proof.admin, join(work, '.git')) + '\n')
    assert.equal(proveWorktree(work)?.main, main)
  })
  it('Windows refuses proof', () => { assert.equal(proveWorktree(work, { platform: 'win32' }), null) })
  for (const forgery of ['pointer', 'backlink', 'common', 'symlink', 'prefix']) it(`refuses forged ${forgery}`, () => {
    const proof = proveWorktree(work)
    if (forgery === 'pointer') { const fake = join(root, 'fake')
    fs.mkdirSync(fake)
    put(fake, '.git', `gitdir: ${proof.admin}\n`)
    assert.equal(proveWorktree(fake), null)
    return }
    if (forgery === 'backlink') put(proof.admin, 'gitdir', join(main, '.git') + '\n')
    if (forgery === 'common') fs.unlinkSync(join(proof.admin, 'commondir'))
    if (forgery === 'symlink') { fs.renameSync(proof.admin, proof.admin + '-real')
    fs.symlinkSync(proof.admin + '-real', proof.admin) }
    if (forgery === 'prefix') { const fake = join(main, '.git', 'worktrees-lookalike', 'x')
    fs.mkdirSync(fake, { recursive: true })
    put(fake, 'commondir', '../..\n')
    put(fake, 'gitdir', join(work, '.git') + '\n')
    put(work, '.git', `gitdir: ${fake}\n`) }
    assert.equal(proveWorktree(work), null)
  })
  it('identical unrelated folder is untrusted', async () => {
    await approve()
    const other = join(root, 'other')
    fs.cpSync(work, other, { recursive: true, filter: (p) => !p.endsWith('/.git') })
    assert.equal(getFolderTrustState(other).status, 'untrusted')
  })
  it('v2 alone, old policy and downgrade keep direct trust but no copy trust', async () => {
    await trustFolder(main, scanFolderSettings(main).digest)
    assert.equal(state().copyMismatch?.reason, 'policy_old')
    await approve()
    const data = JSON.parse(fs.readFileSync(folderTrustStorePath()))
    data.records.find((r) => r.kind === 'copyset').copyPolicy = 999
    fs.writeFileSync(folderTrustStorePath(), JSON.stringify(data))
    assert.equal(state().status, 'untrusted')
    data.records = data.records.filter((r) => r.v === 2)
    fs.writeFileSync(folderTrustStorePath(), JSON.stringify(data))
    assert.equal(getFolderTrustState(main).status, 'trusted')
    assert.equal(state().status, 'untrusted')
  })
  it('stale reviewed copyDigest refuses and writes no new approval', async () => {
    const reviewed = getFolderTrustState(main)
    put(main, 'CLAUDE.md', 'changed')
    assert.equal((await trustFolder(main, reviewed.digest, reviewed.copyDigest)).code, 'FOLDER_TRUST_CHANGED')
    assert.equal(loadFolderTrustRecords().length, 0)
  })
  it('main instruction change invalidates copies without changing direct digest or trust', async () => {
    await approve()
    const digest = scanFolderSettings(main).digest
    put(main, 'CLAUDE.md', 'changed')
    assert.equal(scanFolderSettings(main).digest, digest)
    assert.equal(getFolderTrustState(main).status, 'trusted')
    assert.equal(state().copyMismatch?.reason, 'approval_stale')
  })
  it('direct record decides without copy fallthrough', async () => {
    await approve()
    put(work, '.claude/settings.json', '{"model":"other"}')
    await trustFolder(work, scanFolderSettings(work).digest)
    put(work, '.claude/settings.json', '{"model":"sonnet"}')
    assert.equal(state().status, 'untrusted')
    assert.equal(state().via, 'direct')
  })
  it('deny is replaced by direct trust', async () => {
    await approve()
    assert.equal((await untrustFolder(work, { scope: 'copy' })).ok, true)
    assert.equal(state().copyMismatch?.reason, 'denied')
    await trustFolder(work, scanFolderSettings(work).digest)
    assert.equal(state().status, 'trusted')
    assert.equal(state().via, 'direct')
  })
  it('status line returns without a copy scan', async () => {
    await approve()
    const count = scanCountForTest()
    assert.doesNotThrow(() => readTrustedProjectSettings(work))
    assert.equal(readTrustedProjectSettings(work), null)
    assert.equal(scanCountForTest(), count)
  })
  it('stale sibling directDigest refuses', async () => {
    await approve()
    const data = JSON.parse(fs.readFileSync(folderTrustStorePath()))
    data.records.find((r) => r.kind === 'copyset').directDigest = '0'.repeat(64)
    fs.writeFileSync(folderTrustStorePath(), JSON.stringify(data))
    assert.equal(state().copyMismatch?.reason, 'approval_stale')
  })
})

describe('copy surfaces', () => {
  for (const path of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.mcp.json', '.claude/settings.json', '.claude/skills/demo/SKILL.md', '.claude/agents/demo.md', '.claude/commands/demo.md', '.claude/rules/demo.md', '.claude/agent-memory/demo.md', '.claude/output-styles/demo.md', '.claude/hooks/example', 'nested/.claude/future/example']) {
    for (const change of ['changed', 'added', 'removed']) it(`${change} ${path} refuses`, async () => {
      const value = path.endsWith('.json') ? '{}' : 'original'
      if (change !== 'added') { put(main, path, value)
      put(work, path, value) }
      else { fs.rmSync(join(main, path), { force: true })
      fs.rmSync(join(work, path), { force: true }) }
      await approve()
      if (change === 'removed') fs.unlinkSync(join(work, path))
      else put(work, path, path.endsWith('.json') ? '{"model":"new"}' : 'changed')
      assert.equal(state().status, 'untrusted')
    })
  }
  it('main nested worktree is skipped by proof, unproved worktrees content is covered', async () => {
    const nested = join(main, '.claude/worktrees/valid')
    git(main, 'worktree', 'add', '-qb', 'nested', nested)
    await approve()
    assert.equal(getFolderTrustState(nested).status, 'trusted')
    put(main, '.claude/worktrees/unproved/rule', 'new')
    assert.equal(getFolderTrustState(nested).status, 'untrusted')
  })
  it('a proved worktree inside W refuses', async () => {
    await approve()
    git(main, 'worktree', 'add', '-qb', 'nested-copy', join(work, 'nested'))
    assert.equal(state().status, 'untrusted')
  })
  it('tracked node_modules refuses, untracked installed dependencies pass', async () => {
    put(work, 'node_modules/demo/CLAUDE.md', 'untracked')
    await approve()
    assert.equal(state().status, 'trusted')
    git(work, 'add', '--', 'node_modules/demo/CLAUDE.md')
    assert.equal(state().status, 'untrusted')
  })
  it('links bind target-only changes and refuse outside targets', async () => {
    for (const dir of [main, work]) { put(dir, 'target', 'same')
    fs.symlinkSync('../target', join(dir, '.claude/extra')) }
    await approve()
    assert.equal(state().status, 'trusted')
    put(work, 'target', 'changed')
    assert.equal(state().status, 'untrusted')
    fs.unlinkSync(join(work, '.claude/extra'))
    fs.symlinkSync(join(main, 'target'), join(work, '.claude/extra'))
    assert.equal(state().status, 'untrusted')
    assert.equal(state().copyMismatch?.reason, 'scan_error', 'outside links refuse the scan before comparing contents')
  })
  it('import chains are covered and cycles or more than four hops refuse', async () => {
    for (const dir of [main, work]) { put(dir, 'CLAUDE.md', '@one')
    put(dir, 'one', '@two')
    put(dir, 'two', 'same') }
    await approve()
    assert.equal(state().status, 'trusted')
    put(work, 'two', '@one')
    assert.equal(state().status, 'untrusted')
    put(work, 'two', '@three')
    put(work, 'three', '@four')
    put(work, 'four', '@five')
    put(work, 'five', 'x')
    assert.equal(scanCopySet(work).copyRefusals[0]?.reason, 'scan_error')
  })
  it('copy IO refuses changed snapshots and exhausted budgets', () => {
    const io = copyIO()
    io.read(join(main, 'CLAUDE.md'))
    put(main, 'CLAUDE.md', 'different')
    assert.throws(() => io.verify(), /changed/)
    assert.equal(scanCopySet(main, { io: copyIO({ maxFiles: 0 }) }).copyRefusals[0]?.reason, 'scan_error')
  })
})

describe('policy and CI load-surface contract', () => {
  it('pins the policy and load surfaces', () => {
    assert.equal(copyPolicy, 3)
    assert.deepEqual(COPY_LOAD_SURFACES, ['.claude/**', 'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.mcp.json', 'instruction-and-rule-imports', 'ancestor-files', 'main-read-through'])
  })
  for (const key of ['hooks', 'statusLine', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper', 'fileSuggestion', 'additionalDirectories', 'autoMemoryDirectory', 'claudeMdExcludes', 'worktree', 'unknown', '__proto__', 'Model', 'Hooks']) it(`refuses ${key}`, () => { assert.notEqual(classifyCopyDocument(`{"${key}":{}}`, 'settings'), null) })
  for (const text of ['{"model":"x","model":"y"}', '[]', 'null', '{"env":{"X":"1"}}', '{"enabledPlugins":{"x":false}}', '{"extraKnownMarketplaces":{}}', '{"mcpServers":{"x":{"command":"example"}}}']) it(`refuses ${text}`, () => { assert.notEqual(classifyCopyDocument(text, 'settings'), null) })
  for (const key of ['hooks', 'mcpServers']) it(`refuses frontmatter ${key}`, () => { assert.notEqual(classifyCopyDocument(`---\n${key}:\n  x:\n    command: example\n---\nbody`, 'frontmatter'), null) })
  it('allows plain settings and only static remote MCP', () => {
    assert.equal(classifyCopyDocument('{"model":"x","permissions":{"allow":["Read"]},"env":{},"enabledPlugins":{},"attribution":{"commit":""}}', 'settings'), null)
    assert.equal(classifyCopyDocument('{"mcpServers":{"x":{"type":"http","url":"https://example.invalid","headers":{"X":"static"}}}}', 'mcp'), null)
    assert.notEqual(classifyCopyDocument('{"mcpServers":{"x":{"url":"https://example.invalid","headersHelper":"x"}}}', 'mcp'), null)
  })
})


describe('copy integration and remaining namespaces', () => {
  function context() {
    const entries = new Map([['m', { cwd: main, provider: 'claude-sdk' }], ['w', { cwd: work, provider: 'claude-sdk' }]])
    const sent = [], broadcasts = []
    return {
      sent, broadcasts,
      ctx: { sessions: { sessionManager: { getSession: (id) => entries.get(id), listSessions: () => [...entries].map(([sessionId, entry]) => ({ sessionId, ...entry })) } }, transport: { send: (_ws, msg) => sent.push(msg), broadcastToSession: (id, msg) => broadcasts.push([id, msg]) } },
    }
  }
  const primary = { id: 'owner', isPrimaryToken: true }
  it('target main derives the session proof and scope main preserves direct worktree records', async () => {
    const review = getFolderTrustState(main)
    const { ctx, sent, broadcasts } = context()
    await folderTrustHandlers.trust_folder({}, primary, { sessionId: 'w', target: 'main', path: root, digest: review.digest, copyDigest: review.copyDigest }, ctx)
    assert.equal(getFolderTrustState(main).status, 'trusted')
    assert.equal(state().status, 'trusted')
    assert.deepEqual(broadcasts.map(([id]) => id).sort(), ['m', 'w'])
    await trustFolder(work, scanFolderSettings(work).digest)
    await folderTrustHandlers.untrust_folder({}, primary, { sessionId: 'w', target: 'main', scope: 'main' }, ctx)
    assert.equal(getFolderTrustState(main).status, 'untrusted')
    assert.equal(state().status, 'trusted')
    assert.deepEqual(sent.at(-1).directWorktrees, [work])
  })
  it('target main refuses an unproved session folder before any write', async () => {
    const { ctx, sent } = context()
    const review = getFolderTrustState(main)
    await assert.doesNotReject(() => folderTrustHandlers.trust_folder({ readyState: 1 }, primary, { sessionId: 'm', target: 'main', digest: review.digest, copyDigest: review.copyDigest }, ctx))
    assert.equal(sent[0].code, 'FOLDER_TRUST_NOT_APPLIED')
    assert.equal(loadFolderTrustRecords().length, 0)
  })
  it('broadcasts copies on failed trust writes', async () => {
    await approve()
    const { ctx, broadcasts } = context()
    setLockFenceHookForTest(() => { throw new Error('synthetic write failure') })
    await folderTrustHandlers.untrust_folder({}, primary, { sessionId: 'w', scope: 'main' }, ctx)
    assert.deepEqual(broadcasts.map(([id]) => id).sort(), ['m', 'w'])
  })
  it('broadcast retains a copy dependency when the proof disappears', async () => {
    await approve()
    const { ctx, broadcasts } = context()
    buildFolderTrustStateMessage('w', ctx.sessions.sessionManager.getSession('w'))
    fs.unlinkSync(join(work, '.git'))
    await broadcastFolderTrustState(ctx, main)
    assert.deepEqual(broadcasts.map(([id]) => id).sort(), ['m', 'w'])
    assert.equal(broadcasts.find(([id]) => id === 'w')[1].status, 'untrusted')
  })
  it('redacts every new path-bearing field for bound clients', () => {
    const frame = { type: 'folder_trust_state', sessionId: 'w', status: 'trusted', copyOf: main, copyMismatch: { files: [{ path: main }] }, copySummary: { copyRefusals: [{ path: main }] }, mainReview: { path: main }, digest: 'x', copyDigest: 'y', summary: { files: [main] } }
    assert.deepEqual(frameForBoundClient(frame), { type: 'folder_trust_state', sessionId: 'w', status: 'trusted' })
  })
  it('single launch request and no display-cache answer', async () => {
    await approve()
    assert.equal(state().status, 'trusted')
    const before = workerScanCountForTest()
    assert.equal((await getFolderTrustStateForLaunch(work)).status, 'trusted')
    assert.equal(workerScanCountForTest() - before, 1)
    put(work, 'CLAUDE.md', 'changed')
    assert.equal((await getFolderTrustStateForLaunch(work)).status, 'untrusted')
  })
  it('records changed after scan cannot reuse a copy decision', async () => {
    await approve()
    const scan = scanFolderTrust(work)
    assert.equal(resolveFolderTrust(work, { scan }).status, 'trusted')
    assert.equal(resolveFolderTrust(work, { scan, records: [] }).status, 'untrusted')
  })
  it('worker failure and Windows resolver always refuse copies', async () => {
    await approve()
    setWorkerForTest({ url: new URL('./fixtures/folder-trust-crash-worker.mjs', import.meta.url) })
    assert.equal(await projectSettingsAllowedAsync(work), false)
    const scan = scanFolderTrust(work, {}, { platform: 'win32' })
    assert.equal(resolveFolderTrust(work, { scan }).status, 'untrusted')
  })
  it('revoking a worktree deletes its direct approval and the deny ends with the worktree', async () => {
    await approve()
    await trustFolder(work, scanFolderSettings(work).digest)
    await untrustFolder(work, { scope: 'copy' })
    assert.equal(loadFolderTrustRecords().some((r) => r.v === 2 && r.path === work), false)
    assert.equal(state().copyMismatch?.reason, 'denied')
    git(main, 'worktree', 'remove', '--force', work)
    // Reading never discards a deny; the next locked write drops one whose worktree is gone.
    assert.equal(loadFolderTrustRecords().some((r) => r.kind === 'deny'), true)
    await untrustFolder(root)
    assert.equal(loadFolderTrustRecords().some((r) => r.kind === 'deny' && r.path === work), false)
    git(main, 'worktree', 'add', '-qb', 'replacement', work)
    assert.equal(state().status, 'trusted')
  })
  it('a worktree recreated at a revoked path stays revoked while the deny is still stored', async () => {
    await approve()
    await untrustFolder(work, { scope: 'copy' })
    git(main, 'worktree', 'remove', '--force', work)
    git(main, 'worktree', 'add', '-qb', 'replacement', work)
    assert.equal(state().copyMismatch?.reason, 'denied')
  })
  it('extra abs file above W refuses; approved abs absent from W is allowed', async () => {
    const elsewhere = join(root, 'elsewhere')
    fs.mkdirSync(elsewhere)
    git(main, 'worktree', 'move', work, join(elsewhere, 'work'))
    work = join(elsewhere, 'work')
    await approve()
    put(elsewhere, 'AGENTS.md', 'extra')
    assert.equal(state().copyMismatch?.reason, 'copy_differs')
    fs.unlinkSync(join(elsewhere, 'AGENTS.md'))
    assert.equal(state().status, 'trusted')
    // Main-only ancestor is approved but not an ancestor of W.
    const parent = join(root, 'main-parent')
    fs.mkdirSync(parent)
    const otherMain = join(parent, 'main')
    fs.renameSync(main, otherMain)
    main = otherMain
    git(main, 'worktree', 'repair', work)
    put(parent, 'CLAUDE.md', 'main ancestor')
    await approve()
    assert.equal(state().status, 'trusted')
  })
  it('changed, added and removed abs imports refuse', async () => {
    put(root, 'outside', 'approved')
    for (const dir of [main, work]) put(dir, 'CLAUDE.md', '@../outside')
    await approve()
    assert.equal(state().status, 'trusted')
    put(root, 'outside', 'changed')
    assert.equal(state().status, 'untrusted')
    fs.unlinkSync(join(root, 'outside'))
    assert.equal(state().status, 'untrusted')
  })
  it('ancestor main files use anc and stay distinct from rel', async () => {
    const nested = join(main, '.claude/worktrees/child')
    git(main, 'worktree', 'add', '-qb', 'anc-child', nested)
    await approve()
    const scan = scanFolderTrust(nested)
    assert.ok(scan.copyReview.copySet.entries.some((e) => e.ns === 'anc' && e.path === 'CLAUDE.md'))
    assert.ok(scan.copyReview.copySet.entries.some((e) => e.ns === 'rel' && e.path === 'CLAUDE.md'))
    assert.equal(resolveFolderTrust(nested, { scan }).status, 'trusted')
    put(main, 'CLAUDE.md', 'changed')
    assert.equal(getFolderTrustState(nested).status, 'untrusted')
  })
  it('nested repositories index tracked dependencies too', async () => {
    for (const dir of [main, work]) {
      const sub = join(dir, 'nested')
      fs.mkdirSync(sub)
      git(sub, 'init', '-q')
      put(sub, 'file', 'tracked')
      git(sub, 'add', '--', 'file')
      git(sub, 'commit', '-qm', 'fixture')
    }
    await approve()
    assert.equal(state().status, 'trusted')
    put(work, 'nested/node_modules/demo/CLAUDE.md', 'new')
    git(join(work, 'nested'), 'add', '--', 'node_modules/demo/CLAUDE.md')
    assert.equal(state().status, 'untrusted')
  })
  it('case variants are recognized and filesystem aliases prove by identity', async (t) => {
    for (const dir of [main, work]) put(dir, 'nested/.CLAUDE/rules/UPPER.MD', 'same')
    await approve()
    assert.equal(state().status, 'trusted')
    put(work, 'nested/.CLAUDE/rules/UPPER.MD', 'new')
    assert.equal(state().status, 'untrusted')
    if (!fs.existsSync(join(root, 'WORK'))) { t.diagnostic('case-sensitive volume: real alias check skipped')
    return }
    assert.equal(proveWorktree(join(root, 'WORK'))?.main, main)
    t.diagnostic('real case-insensitive filesystem alias accepted')
  })
  it('the repository folder must be written as .git', (t) => {
    if (!fs.existsSync(join(main, '.GIT'))) { t.diagnostic('case-sensitive volume: no alias to write')
    return }
    const pointer = join(work, '.git')
    const common = join(proveWorktree(work).admin, 'commondir')
    for (const [file, from, to] of [[pointer, '/.git/', '/.GIT/'], [common, '../..', '../../../.GIT']]) {
      const text = fs.readFileSync(file, 'utf8')
      fs.writeFileSync(file, text.replace(from, to))
      assert.notEqual(fs.readFileSync(file, 'utf8'), text)
      assert.equal(proveWorktree(work), null, file)
      fs.writeFileSync(file, text)
      assert.ok(proveWorktree(work))
    }
  })
  it('injected path-identity refusal is enforced throughout proof', () => {
    const io = copyIO()
    assert.ok(proveWorktree(work, { io }))
    assert.equal(proveWorktree(work, { io: { ...copyIO(), same: () => false } }), null)
  })
  it('injected identity checks cover each case-alias comparison', () => {
    const calls = []
    const io = copyIO()
    assert.ok(proveWorktree(work, { io: { ...io, same: (a, b) => { calls.push([a, b])
    return io.same(a, b) } } }))
    assert.equal(calls.length, 6)
    for (let mismatch = 0; mismatch < calls.length; mismatch++) {
      const probe = copyIO()
      let call = 0
      const proof = proveWorktree(work, { io: { ...probe, same: (a, b) => call++ === mismatch ? !probe.same(a, b) : probe.same(a, b) } })
      assert.equal(proof, null, `identity comparison ${mismatch + 1} is mandatory`)
    }
  })
  it('reads real git v3 and prefix-compressed v4 indexes', async () => {
    for (const version of [3, 4]) {
      for (const dir of [main, work]) {
        if (version === 4) git(dir, 'update-index', '--no-skip-worktree', 'similar/long-prefix/first')
        put(dir, 'similar/long-prefix/first', 'one')
        put(dir, 'similar/long-prefix/second', 'two')
        git(dir, 'add', '--', 'similar/long-prefix/first', 'similar/long-prefix/second')
        if (version === 3) git(dir, 'update-index', '--skip-worktree', 'similar/long-prefix/first')
        git(dir, 'update-index', '--index-version', String(version))
        const index = fs.readFileSync(join(dir === main ? join(main, '.git') : proveWorktree(work).admin, 'index'))
        assert.equal(index.readUInt32BE(4), version)
        assert.ok(parseCopyIndex(index)?.includes('similar/long-prefix/second'))
      }
      await approve()
      assert.equal(state().status, 'trusted')
    }
  })
  it('walks real submodules and checks their protected indexes', async () => {
    const source = join(root, 'submodule-source')
    fs.mkdirSync(source)
    git(source, 'init', '-q')
    put(source, 'CLAUDE.md', 'submodule instruction')
    git(source, 'add', '--', 'CLAUDE.md')
    git(source, 'commit', '-qm', 'fixture')
    for (const dir of [main, work]) git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', source, 'submodule')
    await approve()
    assert.equal(state().status, 'trusted')
    put(work, 'submodule/CLAUDE.md', 'different')
    assert.equal(state().status, 'untrusted')
    put(work, 'submodule/CLAUDE.md', 'submodule instruction')
    put(work, 'submodule/node_modules/demo/CLAUDE.md', 'tracked')
    git(join(work, 'submodule'), 'add', '--', 'node_modules/demo/CLAUDE.md')
    assert.equal(state().status, 'untrusted')
  })
  for (const path of ['.claude/workflows/step', '.claude/skills/plugin/.claude-plugin/plugin.json', '.claude/plugin.json']) it(`D1 refuses ${path} without changing direct trust`, async () => {
    put(main, path, '{}')
    const direct = scanFolderSettings(main)
    await trustFolder(main, direct.digest)
    const reviewed = getFolderTrustState(main)
    assert.equal(reviewed.status, 'trusted')
    assert.equal(reviewed.digest, direct.digest)
    assert.equal(reviewed.copySummary.copyRefusals[0]?.reason, 'runs_commands')
  })
  it('a refused review stores direct trust without a copy-set sibling', async () => {
    put(main, '.claude/settings.json', '{"hooks":{}}')
    const review = getFolderTrustState(main)
    assert.equal(review.copySummary.copyRefusals[0]?.reason, 'runs_commands')
    assert.equal((await trustFolder(main, review.digest, review.copyDigest)).ok, true)
    assert.equal(getFolderTrustState(main).status, 'trusted')
    assert.equal(loadFolderTrustRecords().some((r) => r.kind === 'copyset'), false)
  })
  it('copy refusal details are capped', () => {
    for (let i = 0; i < 12; i++) put(work, `.claude/plugins/${i}/plugin.json`, '{}')
    assert.equal(scanCopySet(work).copyRefusals.length, 10)
  })
  it('imports include escaped spaces, fences, symlinks and missing candidates', async () => {
    for (const dir of [main, work]) {
      put(dir, 'target file', 'approved')
      fs.symlinkSync('target file', join(dir, 'import-link'))
      put(dir, 'CLAUDE.md', '```\n@target\\ file\n```\n`@import-link` @missing @types/node')
    }
    await approve()
    assert.equal(state().status, 'trusted')
    put(work, 'target file', 'changed')
    assert.equal(state().status, 'untrusted')
  })
  it('directory links load contents and dangling or cyclic links refuse', async () => {
    for (const dir of [main, work]) { put(dir, 'target-dir/rule', 'same')
    fs.symlinkSync('../target-dir', join(dir, '.claude/linked')) }
    await approve()
    assert.equal(state().status, 'trusted')
    put(work, 'target-dir/rule', 'different')
    assert.equal(state().status, 'untrusted')
    fs.symlinkSync('missing', join(work, '.claude/dangling'))
    assert.equal(scanCopySet(work).copyRefusals[0]?.reason, 'scan_error')
    fs.unlinkSync(join(work, '.claude/dangling'))
    fs.symlinkSync('.', join(work, '.claude/cycle'))
    assert.equal(scanCopySet(work).copyRefusals[0]?.reason, 'scan_error')
    fs.unlinkSync(join(work, '.claude/cycle'))
    fs.symlinkSync('../.git', join(work, '.claude/admin'))
    assert.equal(scanCopySet(work).copyRefusals[0]?.reason, 'scan_error')
  })
  it('copy reads fail closed on an edit during the scan', () => {
    const io = copyIO()
    const read = io.read
    io.read = (path, ...args) => {
      const bytes = read(path, ...args)
      if (path === join(work, 'CLAUDE.md')) put(work, 'CLAUDE.md', 'changed during scan')
      return bytes
    }
    assert.equal(scanCopySet(work, { io }).copyRefusals[0]?.reason, 'scan_error')
  })
})


describe('matching copy launch paths', () => {
  it('web remote and teleport keep copy trust disabled while preserving direct trust', async () => {
    await approve()
    const manager = new WebTaskManager({ cwd: work })
    const task = { taskId: 'web-copy-test', cwd: work, status: 'pending' }
    manager._tasks.set(task.taskId, task)
    manager._teleportAvailable = true
    manager._verifyBinary = () => 'injected-test-binary'
    let allowed
    let args
    manager._execRemoteTask = (_task, _bin, projectAllowed) => { allowed = projectAllowed }
    manager._execTracked = async (_bin, argv) => { args = argv }
    try {
      manager._spawnRemoteTask(task)
      assert.equal(allowed, false)
      await manager.teleportTask(task.taskId)
      assert.equal(args[args.indexOf('--setting-sources') + 1], 'user')
      await trustFolder(work, scanFolderSettings(work).digest)
      await manager.teleportTask(task.taskId)
      assert.equal(args[args.indexOf('--setting-sources') + 1], 'user,project')
    } finally { manager.destroy() }
  })
  it('CLI starts with project settings and never local', async () => {
    await approve()
    const session = new CliSession({ cwd: work, stateFilePath: join(root, 'state.json') })
    let args
    session._spawnPersistentProcess = (argv) => { args = argv }
    try {
      session.start()
      for (let i = 0; i < 500 && !args; i++) await new Promise((r) => setTimeout(r, 10))
      assert.ok(args, 'CLI reached spawn')
      assert.equal(args[args.indexOf('--setting-sources') + 1], 'user,project')
    } finally { session.destroy() }
  })
  it('SDK queries with project settings and never local', async () => {
    await approve()
    const session = new SdkSession({ cwd: work, stateFilePath: join(root, 'state.json') })
    session._fetchSupportedModels = () => {}
    let sources
    session._callQuery = (args) => {
      sources = args.options.settingSources
      return (async function* () { yield { type: 'result', session_id: 'copy-test', total_cost_usd: 0, duration_ms: 1, num_turns: 1, usage: {} } })()
    }
    try { await session.sendMessage('test')
    assert.deepEqual(sources, ['user', 'project']) } finally { session.destroy() }
  })
  it('TUI spawn and generated MCP settings share the copy decision', async () => {
    await approve()
    const session = new ClaudeTuiSession({ cwd: work, port: 65000, skillsDir: join(root, 'skills'), repoSkillsDir: null })
    fs.mkdirSync(join(root, 'skills'))
    session._sessionId = 'copy-test'
    session._conversationPersisted = () => true
    session._sinkDir = root
    session._settingsPath = session._writeHookSettings({ permissionsEnabled: false })
    session._buildCombinedSkillsPrefix = () => ''
    session.on('error', () => {})
    let args
    session._ptyModOverride = { spawn: (_cmd, argv) => { args = argv
    throw new Error('captured test spawn') } }
    try {
      await session._spawnPty(true)
      assert.ok(args, 'TUI reached its injected spawn')
      assert.equal(args[args.indexOf('--setting-sources') + 1], 'user,project')
      assert.equal(JSON.parse(fs.readFileSync(session._settingsPath)).enableAllProjectMcpServers, true)
    } finally { session.destroy() }
  })
})

describe('namespace change matrix', () => {
  for (const ns of ['anc', 'abs']) {
    for (const path of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.mcp.json', '.claude/rules/example.md']) {
      for (const change of ['changed', 'added', 'removed']) it(`${ns} ${change} ${path} refuses`, async () => {
        const location = ns === 'anc' ? main : root
        const original = path.endsWith('.json') ? '{}' : 'approved'
        if (change === 'added') fs.rmSync(join(location, path), { force: true })
        else put(location, path, original)
        if (ns === 'anc') {
          if (change !== 'added' || path === 'CLAUDE.md') git(main, 'add', '--', path)
          git(main, 'commit', '--allow-empty', '-qm', 'fixture review')
          const nested = join(main, '.claude/worktrees/matrix')
          git(main, 'worktree', 'add', '-qb', 'matrix', nested)
          work = nested
        }
        await approve()
        assert.equal(state().status, 'trusted')
        if (change === 'removed') fs.unlinkSync(join(location, path))
        else put(location, path, path.endsWith('.json') ? '{"mcpServers":{}}' : 'different')
        assert.equal(state().status, 'untrusted')
      })
    }
  }
  for (const change of ['changed', 'added', 'removed']) it(`rel ${change} imported file refuses`, async () => {
    for (const dir of [main, work]) {
      put(dir, 'CLAUDE.md', '@imported')
      if (change !== 'added') put(dir, 'imported', 'approved')
    }
    await approve()
    if (change === 'removed') fs.unlinkSync(join(work, 'imported'))
    else put(work, 'imported', 'different')
    assert.equal(state().status, 'untrusted')
  })
})

describe('copy review of a folder whose .git is a link (#10402)', () => {
  let proj, store
  const dotGit = () => join(proj, '.git')
  const copyReview = () => scanFolderTrust(proj).copyReview
  const linkTo = (target) => {
    fs.rmSync(dotGit(), { recursive: true, force: true })
    fs.symlinkSync(target, dotGit())
  }
  const moveGit = () => {
    fs.renameSync(dotGit(), store)
    fs.symlinkSync('../proj-store', dotGit())
  }
  const refusesScan = () => assert.deepEqual(copyReview().copyRefusals, [{ reason: 'scan_error' }])
  beforeEach(() => {
    proj = join(root, 'proj')
    store = join(root, 'proj-store')
    put(proj, '.claude/settings.json', '{}')
    git(proj, 'init', '-q')
    git(proj, 'add', '--', '.claude/settings.json')
    git(proj, 'commit', '-qm', 'fixture')
    invalidateFolderTrustCache()
  })

  it('reads the folder as with a real .git, says why worktrees cannot match, saves no copy approval', async () => {
    const real = copyReview()
    assert.deepEqual(real.copyRefusals, [])
    moveGit()
    const linked = copyReview()
    assert.deepEqual(linked.copyRefusals, [{ reason: 'linked_git' }])
    assert.deepEqual(linked.copySet, real.copySet)
    assert.deepEqual(linked.counts, real.counts)
    const review = getFolderTrustState(proj)
    assert.equal((await trustFolder(proj, review.digest, review.copyDigest)).ok, true)
    assert.equal(getFolderTrustState(proj).status, 'trusted')
    assert.deepEqual(loadFolderTrustRecords().map((r) => r.kind ?? r.v), [2])
  })
  it('a worktree of a linked-.git repository still needs its own approval', async () => {
    moveGit()
    const copy = join(root, 'proj-copy')
    git(proj, 'worktree', 'add', '-qb', 'linked-copy', copy)
    const review = getFolderTrustState(proj)
    await trustFolder(proj, review.digest, review.copyDigest)
    assert.equal(proveWorktree(copy), null)
    const state = getFolderTrustState(copy)
    assert.equal(state.status, 'untrusted')
    assert.equal(state.copyMismatch?.reason, 'not_a_worktree')
    assert.equal((await getFolderTrustStateForLaunch(copy)).status, 'untrusted')
  })
  it('a link replaced by the real folder still asks for a new approval before worktrees match', async () => {
    moveGit()
    const review = getFolderTrustState(proj)
    await trustFolder(proj, review.digest, review.copyDigest)
    fs.unlinkSync(dotGit())
    fs.renameSync(store, dotGit())
    const copy = join(root, 'proj-copy')
    git(proj, 'worktree', 'add', '-qb', 'later-copy', copy)
    assert.equal(getFolderTrustState(copy).copyMismatch?.reason, 'policy_old')
  })
  it('a dangling link refuses', () => {
    linkTo(join(root, 'nowhere'))
    refusesScan()
  })
  it('a link to a file refuses', () => {
    put(root, 'pointer', `gitdir: ${dotGit()}\n`)
    linkTo(join(root, 'pointer'))
    refusesScan()
  })
  it('a looping link refuses', () => {
    linkTo('.git')
    refusesScan()
  })
  it('a link to a folder that is not a git directory refuses', () => {
    fs.mkdirSync(store)
    linkTo(store)
    refusesScan()
    put(store, 'index', 'not an index')
    refusesScan()
  })
  for (const when of ['between the check and the resolve', 'after the index is read']) it(`a link retargeted ${when} refuses`, () => {
    moveGit()
    const other = join(root, 'other-store')
    fs.mkdirSync(other)
    fs.copyFileSync(join(store, 'index'), join(other, 'index'))
    const io = copyIO()
    const call = when === 'after the index is read' ? 'read' : 'real'
    const trigger = call === 'read' ? join(store, 'index') : dotGit()
    const original = io[call]
    let swapped = false
    io[call] = (path, ...args) => {
      if (path === trigger && call === 'real' && !swapped) { swapped = true
      linkTo(other) }
      const result = original(path, ...args)
      if (path === trigger && call === 'read' && !swapped) { swapped = true
      linkTo(other) }
      return result
    }
    const { copyRefusals } = scanCopySet(proj, { io })
    assert.equal(swapped, true)
    assert.equal(copyRefusals.some((r) => r.reason === 'scan_error'), true)
  })
  it('a linked .git in a nested folder refuses', () => {
    const nested = join(proj, 'vendor')
    fs.mkdirSync(nested)
    fs.symlinkSync(join(proj, '.git'), join(nested, '.git'))
    refusesScan()
  })
  it('a worktree whose nested folder has a linked .git stays untrusted', async () => {
    await approve()
    assert.equal(state().status, 'trusted')
    fs.mkdirSync(join(work, 'vendor'))
    fs.symlinkSync(join(main, '.git'), join(work, 'vendor/.git'))
    assert.equal(state().copyMismatch?.reason, 'scan_error')
  })
})
