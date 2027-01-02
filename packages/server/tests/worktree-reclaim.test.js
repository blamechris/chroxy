import { test, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, realpathSync, openSync, closeSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { WorktreeReclaimer, assertNoWorktreeProcesses, worktreeContains, folderEvidence } from '../src/worktree-reclaim.js'
import { SessionManager } from '../src/session-manager.js'
import { SessionLockManager } from '../src/session-lock.js'
import { OrchestrationManager } from '../src/orchestration/orchestration-manager.js'
import { runWorktreeReclaim } from '../src/cli/worktree-reclaim-cmd.js'
import { createHttpHandler } from '../src/http-routes.js'
import { WsServer } from '../src/ws-server.js'
import { EnvironmentManager } from '../src/environment-manager.js'
import { execFileWithGitConfig } from '../src/git-hardening.js'
import { planRepoGc, applyPlan, sweepOrphanChroxyWorktrees } from '../src/worktree-gc.js'
import { collectWorktreeGc } from '../src/cli/worktree-gc-cmd.js'
import { GIT } from '../src/git.js'

// Inspecting and removing need lsof, so Chroxy refuses both on Windows.
const removalTest = (name, options, fn) => test(name, { ...(fn ? options : {}), ...(process.platform === 'win32' && { skip: 'folder removal is not supported on Windows' }) }, fn || options)
let root, repo, base, path, manager, service
const id = 'a'.repeat(32)
const git = (cwd, args) => asyncGit(cwd, args)
const add = (name, text = 'data') => writeFileSync(join(path, name), text)
const exec = promisify(execFile)
const asyncGit = async (cwd, args) => (await exec(GIT, ['-C', cwd, ...args], { encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })).stdout
const inspection = async () => { const { row, receipt } = await service.inspect(id); return { rows: [row], receipt } }
const removal = async (listing, extra = {}) => ({ id, receipt: (listing || await inspection()).receipt, confirmed: true, ...extra })
const kept = () => { assert.equal(existsSync(path), true); assert.equal(existsSync(join(base, `.keep-${id}`)), true) }

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-reclaim-')))
  repo = join(root, 'repo'); base = join(root, 'worktrees'); path = join(base, id)
  mkdirSync(repo); mkdirSync(base)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.name', 'Test'])
  await git(repo, ['config', 'user.email', 'test@example.invalid'])
  await git(repo, ['config', 'gc.auto', '0'])
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.cache/\n.env\n')
  writeFileSync(join(repo, 'tracked'), 'original\n')
  await git(repo, ['add', '--', '.gitignore', 'tracked'])
  await git(repo, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'initial'])
  await git(repo, ['worktree', 'add', '--detach', path])
  writeFileSync(join(base, `.keep-${id}`), 'keep\n')
  // Real production locking/occupancy/creation methods, without booting providers,
  // restore timers, persistence or any daemon. All state belongs to this fixture.
  manager = Object.assign(Object.create(SessionManager.prototype), {
    _worktreeBase: base, _sessions: new Map(), _failedRestores: new Map(), _locks: new SessionLockManager(),
  })
  // 'linux' keeps the shared admission and locking tests meaningful on Windows too.
  service = new WorktreeReclaimer(manager, null, { git: asyncGit, checkProcesses: () => {}, platform: 'linux' })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

removalTest('lists size and modification time; removes a clean folder and then its marker', async () => {
  const light = await service.list()
  assert.equal(light.rows[0].check, 'Not checked yet')
  assert.equal(light.receipt, undefined)
  const listing = await inspection()
  assert.equal(listing.rows[0].blocker, null)
  assert.ok(listing.rows[0].sizeKib > 0)
  assert.ok(Date.parse(listing.rows[0].modifiedAt))
  assert.deepEqual(await service.remove(await removal(listing)), { ok: true, message: "Folder removed. Branches kept; this folder's private Git history is gone." })
  assert.equal(existsSync(path), false)
  assert.equal(existsSync(join(base, `.keep-${id}`)), false)
  assert.equal((await git(repo, ['worktree', 'list', '--porcelain'])).includes(path), false)
})

for (const [name, change, finding] of [
  ['modified', () => add('tracked', 'edit'), 'tracked files'],
  ['untracked', () => add('new-file'), 'untracked files'],
  ['assume unchanged', async () => { (await git(path, ['update-index', '--assume-unchanged', 'tracked'])); add('tracked', 'hidden') }, 'hidden from status'],
  ['skip worktree', async () => { (await git(path, ['update-index', '--skip-worktree', 'tracked'])); add('tracked', 'hidden') }, 'hidden from status'],
  ['populated submodule', async () => { const head = (await git(repo, ['rev-parse', 'HEAD'])).trim(); (await git(path, ['update-index', '--add', '--cacheinfo', `160000,${head},sub`])); (await git(path, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'gitlink'])); (await git(path, ['branch', 'gitlink-saved'])); mkdirSync(join(path, 'sub')); add('sub/secret') }, 'submodule'],
]) removalTest(`refuses ${name}, even with ignored confirmation`, async () => {
  await change()
  const listing = await inspection()
  assert.ok(listing.rows[0].blocker?.includes(finding), `Expected ${name} to block removal; got ${listing.rows[0].blocker}`)
  await assert.rejects(service.remove(await removal(listing, { confirmIgnored: true })))
  kept()
})

removalTest('unreadable git state fails closed', async () => {
  service.git = async (cwd, args) => { if (args.includes('ls-files')) throw new Error('unreadable'); return (await git(cwd, args)) }
  const listing = await inspection()
  assert.ok(listing.rows[0].blocker.includes('could not be read'))
  await assert.rejects(service.remove(await removal(listing)))
  kept()
})

for (const state of ['live', 'starting', 'closing', 'failed-restore', 'other-id-cwd']) test(`refuses ${state} use`, async () => {
  const listing = await inspection()
  if (state === 'failed-restore') manager._failedRestores.set(id, { saved: { worktreePath: path } })
  else manager._sessions.set(state === 'other-id-cwd' ? 'other' : id, { cwd: join(path, 'nested'), _starting: state === 'starting', _destroying: state === 'closing' })
  await assert.rejects(service.remove(await removal(listing)), /session or orchestration/)
  kept()
})

test('refuses a parked restore under a different id', async () => {
  manager._failedRestores.set('other', { saved: { cwd: path } })
  assert.ok((await inspection()).rows[0].blocker.includes('session'))
  kept()
})

for (const kind of ['cwd', 'integration', 'subtask', 'owner']) test(`refuses orchestration ${kind} references`, async () => {
  const orchestration = Object.assign(Object.create(OrchestrationManager.prototype), { _runs: new Map() })
  const run = { ownedSessions: new Map(), subtasks: new Map() }
  if (kind === 'cwd') run.cwd = path
  if (kind === 'integration') run.integration = { worktreePath: path }
  if (kind === 'subtask') run.subtasks.set('task', { worktreePath: path })
  if (kind === 'owner') run.ownedSessions.set(id, {})
  orchestration._runs.set('run', run)
  service.orchestration = orchestration
  const listing = await inspection()
  await assert.rejects(service.remove(await removal(listing)), /session or orchestration/)
  kept()
})

test('accepts only listed ids and a fresh receipt, never paths or stale receipts', async () => {
  await assert.rejects(service.remove({ id: path, receipt: 'fake', confirmed: true }), /fresh inspection|server list/)
  const listing = await inspection()
  await assert.rejects(service.remove({ ...await removal(listing), id: '../outside' }), /fresh inspection|server list/)
  service.receipts.get(listing.receipt).expires = 0
  await assert.rejects(service.remove(await removal(listing)), /fresh inspection|server list/)
  kept()
})

for (const kind of ['folder', 'base', 'git-pointer']) test(`refuses a symlink at ${kind}`, async () => {
  if (kind === 'git-pointer') {
    const pointer = readFileSync(join(path, '.git'))
    rmSync(join(path, '.git')); writeFileSync(join(root, 'pointer'), pointer); symlinkSync(join(root, 'pointer'), join(path, '.git'))
  } else if (kind === 'folder') {
    await git(repo, ['worktree', 'move', path, join(root, 'outside')]); symlinkSync(join(root, 'outside'), path)
  } else {
    const link = join(root, 'linked-base'); symlinkSync(base, link); service.base = link
    assert.deepEqual(await service.list(), { rows: [], message: 'The worktrees folder is a link; not listed.' })
    return
  }
  const listing = await inspection()
  await assert.rejects(service.remove(await removal(listing)))
  kept()
})

removalTest('refuses an unregistered directory or a pointer claiming another repository', async () => {
  const listing = await inspection()
  await git(repo, ['worktree', 'remove', path]); mkdirSync(path)
  await assert.rejects(service.remove(await removal(listing)), /unreadable|registration/)
  // The registration still names the original repo; a pointer to a second
  // repo's admin directory must not permit a claimed ownership swap.
  rmSync(path, { recursive: true }); (await git(repo, ['worktree', 'add', '--detach', path]))
  const other = join(root, 'other'); mkdirSync(other); (await git(other, ['init']))
  writeFileSync(join(path, '.git'), `gitdir: ${join(other, '.git/worktrees/fake')}\n`)
  assert.ok((await inspection()).rows[0].blocker)
  kept()
})

removalTest('ignored-only removal requires folder confirmation and lists every ignored root with sizes', async () => {
  mkdirSync(join(path, 'node_modules')); add('node_modules/cache', 'large cache'); add('.env', 'test data')
  const listing = await inspection()
  const row = listing.rows[0]
  assert.equal(row.blocker, null)
  assert.deepEqual(row.ignored.map(e => e.name).sort(), ['.env', 'node_modules/'])
  assert.ok(row.ignored.every(e => e.sizeKib !== null))
  await assert.rejects(service.remove(await removal(listing, { confirmed: false, confirmIgnored: true })), /Confirmation/)
  await assert.rejects(service.remove(await removal(listing)), /Confirm the ignored/)
  kept()
  assert.equal((await service.remove(await removal(listing, { confirmIgnored: true }))).ok, true)
  assert.equal(existsSync(path), false)
})

removalTest('refuses content appearing after listing and during final checks', async () => {
  const listed = await inspection()
  add('new-file')
  await assert.rejects(service.remove(await removal(listed)), /untracked/)
  rmSync(join(path, 'new-file'))
  const listing = await inspection()
  let scans = 0
  service.checkProcesses = () => { if (++scans === 2) add('late-file') }
  await assert.rejects(service.remove(await removal(listing)), /untracked|changed/)
  kept()
})

removalTest('refuses an ignored inventory change after confirmation', async () => {
  mkdirSync(join(path, 'node_modules')); add('node_modules/a')
  const listing = await inspection()
  add('.env')
  await assert.rejects(service.remove(await removal(listing, { confirmIgnored: true })), /changed/)
  kept()
})

test('holds the restore lock and catches a session starting while waiting', async () => {
  const listing = await inspection()
  const release = await manager._locks.acquire(id)
  const pending = service.remove(await removal(listing))
  manager._sessions.set(id, { cwd: path, _starting: true })
  release()
  await assert.rejects(pending, /session or orchestration/)
  kept()
})

test('creation and restore cannot enter a folder reserved for reclaim, and reservation releases on error', async () => {
  await assert.rejects(manager.withWorktreeReclaimLock(id, async () => {
    for (const options of [{ cwd: path }, { cwd: join(path, 'child') }, { restoreWorktreePath: path }, { preserveId: id }]) {
      assert.throws(() => manager.createSession(options), /being reclaimed/)
    }
    throw new Error('stop')
  }), /stop/)
  assert.equal(manager._locks.isLocked(id), false)
  assert.doesNotThrow(() => manager._assertWorktreeNotReclaiming({ cwd: path }))
})

removalTest('commits reached by local branches keep their references after removal', async () => {
  await git(path, ['switch', '-c', 'local-work'])
  add('tracked', 'saved locally'); (await git(path, ['add', '--', 'tracked'])); (await git(path, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'local work']))
  const head = (await git(path, ['rev-parse', 'HEAD'])).trim()
  const listing = await inspection()
  assert.deepEqual(listing.rows[0].lastReferenceCommits, [])
  assert.equal((await service.remove(await removal(listing))).ok, true)
  assert.equal((await git(repo, ['rev-parse', 'local-work'])).trim(), head)
})

removalTest('reports partial removal state and leaves retention marker on failure', async () => {
  const listing = await inspection()
  service.git = async (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') { (await git(cwd, args)); throw new Error('post-remove failure') }
    return (await git(cwd, args))
  }
  const result = await service.remove(await removal(listing))
  assert.equal(result.ok, false)
  assert.equal(result.message, `Removal failed at ${join(base, `.removing-${id}`)}. Folder absent; registration absent; retention marker present. Branches kept.`)
  assert.equal(existsSync(join(base, `.keep-${id}`)), true)
})

removalTest('reports a failed non-forced removal without deleting its marker', async () => {
  const listing = await inspection()
  service.git = async (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') { assert.equal(args.includes('--force'), false); throw Object.assign(new Error('failed'), { code: 1 }) }
    return (await git(cwd, args))
  }
  const result = await service.remove(await removal(listing))
  assert.equal(result.message, `Removal failed at ${path}. Folder present; registration present; retention marker present. Branches kept.`)
  kept()
})

test('process checker refuses missing lsof, warnings and unknown results; accepts only a verified no-match', async () => {
  for (const error of [{ code: 'ENOENT' }, { status: 1, stderr: 'permission denied' }, { status: 2 }, { signal: 'SIGTERM' }]) {
    await assert.rejects(() => assertNoWorktreeProcesses(path, () => { throw error }), /Could not check processes/)
  }
  await assert.rejects(() => assertNoWorktreeProcesses(path, () => ''), /Could not check processes/)
  await assert.rejects(() => assertNoWorktreeProcesses(path, () => 'p123\nnfile'), /process is using/)
  await assert.doesNotReject(() => assertNoWorktreeProcesses(path, () => { throw { status: 1, stdout: '', stderr: '' } }))
})

test('real lsof detects an open file and a process cwd in the temp worktree', async t => {
  try { await exec('lsof', ['-v']) } catch (err) {
    if (err.code === 'ENOENT') { t.skip('lsof unavailable; refusal is tested above'); return }
  }
  await assert.doesNotReject(() => assertNoWorktreeProcesses(path))
  const fd = openSync(join(path, 'tracked'), 'r')
  try { await assert.rejects(() => assertNoWorktreeProcesses(path), /process is using/) } finally { closeSync(fd) }
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"], { cwd: path, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await once(child.stdout, 'data')
    await assert.rejects(() => assertNoWorktreeProcesses(path), /process is using/)
  } finally { child.kill(); await once(child, 'exit') }
})

// Exercise the real HTTP route and primary-token guard in memory; no socket or
// running daemon is contacted. The fixture uses only its temporary repo/HOME.
async function httpCall(body, token = 'owner', { revoke = false, authRequired = true } = {}) {
  let valid = true
  const server = {
    sessionManager: manager, _worktreeReclaimer: service, authRequired,
    _isTokenValid: value => valid && ['owner', 'paired'].includes(value),
    _pairingManager: { isSessionTokenValid: value => value === 'paired' },
    _validatePrimaryBearerAuth: WsServer.prototype._validatePrimaryBearerAuth,
  }
  const request = new PassThrough()
  Object.assign(request, { method: 'POST', url: '/api/worktrees/reclaim', headers: { authorization: `Bearer ${token}` }, socket: { remoteAddress: '127.0.0.1' } })
  let status
  const done = new Promise(resolve => {
    const response = { writeHead(code) { status = code }, end(text) { this.writableEnded = true; resolve({ status, json: JSON.parse(text) }) } }
    createHttpHandler(server)(request, response)
  })
  if (revoke) valid = false
  request.end(JSON.stringify(body))
  return done
}

for (const action of ['list', 'inspect', 'remove']) test(`HTTP refuses unauthorised, paired and limited clients for ${action}`, async () => {
  for (const token of ['invalid', 'paired', 'principal', '']) {
    const result = await httpCall({ action, ...await removal() }, token)
    assert.equal(result.status, 403)
    kept()
  }
})

test('HTTP lists for the owner, refuses paths/extra fields and rechecks credentials after the body', async () => {
  const list = await httpCall({ action: 'list' })
  assert.equal(list.status, 200)
  const result = await httpCall({ action: 'remove', ...await removal(), path })
  assert.equal(result.status, 409)
  assert.equal((await httpCall({ action: 'list' }, 'owner', { revoke: true })).status, 403)
  assert.equal((await httpCall({ action: 'list' }, 'owner', { authRequired: false })).status, 403)
  kept()
})

test('credentials are rechecked after waiting for the session lock', async () => {
  const listing = await inspection()
  const release = await manager._locks.acquire(id)
  let authorized = true
  const pending = service.remove(await removal(listing), () => authorized)
  authorized = false; release()
  await assert.rejects(pending, /Not authorized/)
  kept()
})

function cliDeps(extra = {}) {
  const messages = []
  const calls = []
  return {
    messages, calls, write: text => messages.push(text), interactive: true,
    readConnectionInfo: () => ({ apiToken: 'owner', port: 1234 }),
    fetchFn: async (url, init) => {
      calls.push(JSON.parse(init.body))
      const result = await httpCall(JSON.parse(init.body))
      return { ok: result.status === 200, status: result.status, json: async () => result.json }
    }, ...extra,
  }
}

removalTest('CLI default No, noninteractive refusal, and explicit Yes for ignored-only worktrees', async () => {
  mkdirSync(join(path, 'node_modules')); add('node_modules/a')
  let prompts = 0
  const deps = cliDeps({ confirm: async question => { prompts++; assert.ok(question.includes('[y/N]')); return false } })
  assert.equal((await runWorktreeReclaim(id, {}, deps)).removed, false)
  assert.equal(prompts, 1)
  assert.ok(deps.messages.some(text => text.startsWith('Ignored: "node_modules/"')))
  assert.equal(deps.calls.length, 1)
  kept()
  assert.equal((await runWorktreeReclaim(id, {}, cliDeps({ interactive: false, confirm: () => assert.fail('must not prompt') }))).ok, false)
  assert.equal((await runWorktreeReclaim(id, {}, cliDeps({ confirm: async () => true }))).ok, true)
  assert.equal(existsSync(path), false)
})

test('CLI refuses server not running or unreachable, never falls back to local deletion', async () => {
  const noServer = cliDeps({ readConnectionInfo: () => null, fetchFn: () => assert.fail('must not connect') })
  assert.equal((await runWorktreeReclaim(id, {}, noServer)).message, 'Chroxy server could not answer. Nothing removed.')
  assert.equal((await runWorktreeReclaim(id, {}, cliDeps({ fetchFn: async () => { throw new Error('offline') } }))).ok, false)
  kept()
})

removalTest('production hardened git path removes a clean temporary worktree', async () => {
  service = new WorktreeReclaimer(manager, null, { checkProcesses: () => {} })
  const listing = await inspection()
  assert.equal(listing.rows[0].blocker, null)
  assert.equal((await service.remove(await removal(listing))).ok, true)
})

removalTest('deinitialised submodule admin data refuses even with ignored files; never forces Git', async () => {
  const sub = join(root, 'subsource'); mkdirSync(sub)
  await asyncGit(sub, ['init', '-b', 'main'])
  await asyncGit(sub, ['config', 'user.name', 'Test'])
  await asyncGit(sub, ['config', 'user.email', 'test@example.invalid'])
  writeFileSync(join(sub, 'file'), 'submodule')
  await asyncGit(sub, ['add', '--', 'file'])
  await asyncGit(sub, ['commit', '-m', 'initial submodule'])
  await asyncGit(path, ['-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'sub'])
  await asyncGit(path, ['add', '--', '.gitmodules', 'sub'])
  await asyncGit(path, ['commit', '-m', 'submodule'])
  const inner = join(path, 'sub')
  writeFileSync(join(inner, 'file'), 'private commit')
  await asyncGit(inner, ['add', '--', 'file'])
  await asyncGit(inner, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'private submodule work'])
  const precious = (await asyncGit(inner, ['rev-parse', 'HEAD'])).trim()
  await asyncGit(path, ['submodule', 'deinit', '-f', 'sub'])
  add('.env')
  const admin = (await asyncGit(path, ['rev-parse', '--absolute-git-dir'])).trim()
  const listing = await inspection()
  assert.ok(listing.rows[0].blocker?.includes('modules'), listing.rows[0].blocker)
  await assert.rejects(service.remove(await removal(listing, { confirmIgnored: true, confirmHistory: true })), /modules/)
  assert.equal((await asyncGit(join(admin, 'modules/sub'), ['cat-file', '-t', precious])).trim(), 'commit')
  kept()
})

removalTest('even an ignored-only folder uses non-forced removal when Git allows it', async () => {
  mkdirSync(join(path, 'node_modules')); add('node_modules/a')
  const listing = await inspection()
  service.git = async (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') assert.equal(args.includes('--force'), false)
    return (await git(cwd, args))
  }
  assert.equal((await service.remove(await removal(listing, { confirmIgnored: true }))).ok, true)
})

test('live sessions and creation cannot use a symlink alias of the folder', async () => {
  const alias = join(root, 'alias'); symlinkSync(path, alias)
  manager._sessions.set('other', { cwd: alias })
  assert.ok((await inspection()).rows[0].blocker.includes('session'))
  manager._sessions.clear()
  await manager.withWorktreeReclaimLock(id, async () => {
    assert.throws(() => manager.createSession({ cwd: alias }), /being reclaimed/)
    assert.throws(() => manager.createSession({ cwd: join(alias, 'future-child') }), /being reclaimed/)
  })
  kept()
})

test('external live sessions also reserve their cwd', async () => {
  manager._externalSessions = { getSessions: () => [{ cwd: path }] }
  assert.ok((await inspection()).rows[0].blocker.includes('session'))
  kept()
})

removalTest('a folder swapped for a symlink during the final strict scan is kept', async () => {
  const listing = await inspection()
  const parked = join(root, 'parked')
  let scans = 0
  service.git = async (cwd, args) => {
    const output = (await git(cwd, args))
    if (args[0] === 'ls-files' && args[1] === '-s' && ++scans === 2) {
      renameSync(path, parked); symlinkSync(parked, path)
    }
    return output
  }
  await assert.rejects(service.remove(await removal(listing)), /linked or unreadable/)
  assert.equal(existsSync(join(parked, 'tracked')), true)
  kept()
})

removalTest('marker failure reports that the folder is gone without claiming full success', async () => {
  rmSync(join(base, `.keep-${id}`)); mkdirSync(join(base, `.keep-${id}`))
  const result = await service.remove(await removal())
  assert.deepEqual(result, { ok: false, message: 'Folder removed. Retention marker could not be removed.' })
  assert.equal(existsSync(path), false)
  assert.equal(existsSync(join(base, `.keep-${id}`)), true)
})

removalTest('a new ignored root appearing during the final check requires fresh confirmation', async () => {
  mkdirSync(join(path, 'node_modules')); add('node_modules/a')
  const listing = await inspection()
  let checks = 0
  service.checkProcesses = () => { if (++checks === 2) add('.env') }
  await assert.rejects(service.remove(await removal(listing, { confirmIgnored: true })), /changed/)
  kept()
})

removalTest('a lost removal reply reports unknown state, even if the server removed the folder', async () => {
  const deps = cliDeps({ confirm: async () => true })
  const fetchFn = deps.fetchFn
  deps.fetchFn = async (url, init) => {
    const reply = await fetchFn(url, init)
    if (JSON.parse(init.body).action === 'remove') throw new Error('lost reply')
    return reply
  }
  const result = await runWorktreeReclaim(id, {}, deps)
  assert.equal(result.message, 'Chroxy server could not answer. Folder state is unknown. List it again.')
  assert.equal(existsSync(path), false)
})

// Slow subprocesses, not promise-only stubs: a timer must fire BEFORE each
// command settles, so replacing async execFile with a blocking runner goes red.
const slowCommand = async (delay = 40, options = {}) => (await exec(process.execPath,
  ['-e', `setTimeout(() => process.stdout.write('4\\tfixture\\n'), ${delay})`],
  { encoding: 'utf8', timeout: 2000, maxBuffer: 1024, killSignal: 'SIGKILL', ...options })).stdout

for (const action of ['list', 'inspect', 'remove']) removalTest(`${action} yields to timers during slow commands`, async () => {
  const request = action === 'remove' ? await removal() : null
  let commands = 0
  const responsive = async () => {
    let ticked = false
    const timer = setTimeout(() => { ticked = true }, 0)
    try {
      const output = await slowCommand()
      assert.equal(ticked, true, 'event loop did not run while the command was pending')
      commands++
      return output
    } finally { clearTimeout(timer) }
  }
  const realRun = service.run
  service.run = async (...args) => { await responsive(); return realRun(...args) }
  service.checkProcesses = responsive
  service.git = async (cwd, args) => { await responsive(); return asyncGit(cwd, args) }
  const result = await (action === 'list' ? service.list() : action === 'inspect' ? service.inspect(id) : service.remove(request))
  assert.ok(commands > 0)
  if (action === 'remove') assert.equal(result.ok, true)
  else assert.equal((result.row || result.rows[0]).blocker, null)
})

test('list runs only three sizes at once and never checks Git, processes or ignored content', async () => {
  for (let i = 1; i <= 5; i++) mkdirSync(join(base, String(i).repeat(32)))
  let active = 0, peak = 0
  service.run = async (command, args) => {
    assert.equal(command, 'du')
    assert.equal(args[0], '-sk')
    peak = Math.max(peak, ++active)
    try { return await slowCommand() } finally { active-- }
  }
  service.git = service.checkProcesses = () => assert.fail('list must not inspect')
  const listing = await service.list()
  assert.equal(listing.rows.length, 6)
  assert.equal(peak, 3)
  assert.ok(listing.rows.every(row => row.check === 'Not checked yet' && row.sizeKib === 4))
  assert.equal(service.receipts.size, 0)
})

function assertReleased() {
  assert.equal(manager._locks.isLocked(id), false)
  assert.equal(manager._reclaimingWorktrees?.size || 0, 0)
  assert.equal(service.busy, false)
  assert.doesNotThrow(() => manager._assertWorktreeNotReclaiming({ cwd: path }))
}

removalTest('session creation stays refused across async size, process, Git checks and removal', async () => {
  const request = await removal()
  let checks = 0
  const guard = async () => {
    await slowCommand(10)
    for (const options of [{ cwd: path }, { cwd: join(path, 'child') }, { restoreWorktreePath: path }, { preserveId: id }]) {
      assert.throws(() => manager.createSession(options), /being reclaimed/)
    }
    checks++
  }
  // Keep the inspection fingerprint's real size while still probing this await.
  const originalRun = new WorktreeReclaimer(manager).run
  service.run = async (...args) => { await guard(); return originalRun(...args) }
  service.checkProcesses = guard
  service.git = async (cwd, args) => { await guard(); return asyncGit(cwd, args) }
  assert.equal((await service.remove(request)).ok, true)
  assert.ok(checks >= 10)
  assertReleased()
})

for (const outcome of ['success', 'refusal', 'throw', 'timeout']) removalTest(`removal releases reservation after ${outcome}`, async () => {
  if (outcome === 'timeout') { mkdirSync(join(path, 'node_modules')); add('node_modules/a') }
  const request = await removal()
  let attempts = 0, timedOut = false
  if (outcome === 'timeout') request.confirmIgnored = true
  if (outcome === 'refusal') request.confirmed = false
  if (outcome === 'throw') service.details = async () => { throw new Error('injected check error') }
  if (outcome === 'timeout') service.git = async (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      attempts++
      try { return await slowCommand(10_000, { timeout: 50 }) } finally { timedOut = true }
    }
    if (timedOut) {
      await slowCommand()
      assert.throws(() => manager.createSession({ cwd: path }), /being reclaimed/)
    }
    return asyncGit(cwd, args)
  }
  if (outcome === 'refusal' || outcome === 'throw') await assert.rejects(service.remove(request), /Confirmation|injected/)
  else assert.equal((await service.remove(request)).ok, outcome === 'success')
  if (outcome === 'timeout') assert.equal(attempts, 1, 'timed-out removal must not retry with force')
  assertReleased()
})

removalTest('only folder removal gets the 30 minute limit, so a big folder is not stopped halfway', async () => {
  const request = await removal()
  const limits = []
  service.git = async (cwd, args, options) => {
    limits.push([args[1] === 'remove', options?.timeout])
    return asyncGit(cwd, args)
  }
  assert.equal((await service.remove(request)).ok, true)
  assert.deepEqual(limits.filter(([removing]) => removing), [[true, 30 * 60_000]])
  assert.ok(limits.filter(([removing]) => !removing).every(([, timeout]) => timeout === undefined || timeout === 30_000))
})

removalTest('two removals and an inspect cannot overlap, including while awaiting the session mutex', async () => {
  const request = await removal()
  const release = await manager._locks.acquire(id)
  const first = service.remove(request)
  try {
    assert.throws(() => manager.createSession({ cwd: path }), /being reclaimed/)
    for (const action of [() => service.remove(request), () => service.remove({ ...request, id: 'b'.repeat(32) }), () => service.inspect('b'.repeat(32))]) {
      await assert.rejects(action(), { message: 'Another worktree check or removal is running. Try again later.' })
    }
  } finally { release() }
  assert.equal((await first).ok, true)
  assertReleased()
})

test('inspection receipt authorizes one id only and list grants no receipt', async () => {
  const second = 'b'.repeat(32)
  await git(repo, ['worktree', 'add', '--detach', join(base, second)])
  const { row, receipt } = await service.inspect(id)
  assert.equal(row.id, id)
  assert.equal(service.receipts.get(receipt).id, id)
  assert.equal((await service.list()).receipt, undefined)
  await assert.rejects(service.remove({ id: second, receipt, confirmed: true }), /fresh inspection/)
  assert.equal(existsSync(join(base, second)), true)
  assertReleased()
})

removalTest('last-reference commits exclude all branches, remotes and tags', async () => {
  const original = (await git(path, ['rev-parse', 'HEAD'])).trim()
  await git(repo, ['update-ref', 'refs/remotes/fixture/main', original])
  await git(repo, ['switch', '-c', 'unrelated'])
  writeFileSync(join(repo, 'tracked'), 'unrelated')
  await git(repo, ['add', '--', 'tracked'])
  await git(repo, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'unrelated'])
  const unrelated = (await git(repo, ['rev-parse', 'HEAD'])).trim()
  await git(path, ['switch', '-c', 'chosen'])
  add('tracked', 'tagged'); (await git(path, ['add', '--', 'tracked'])); (await git(path, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'tagged']))
  const tagged = (await git(path, ['rev-parse', 'HEAD'])).trim()
  await git(path, ['tag', 'saved-tag'])
  add('tracked', 'chosen'); (await git(path, ['add', '--', 'tracked'])); (await git(path, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'chosen']))
  const head = (await git(path, ['rev-parse', 'HEAD'])).trim()
  const calls = []
  service.git = async (cwd, args) => { calls.push(args); return asyncGit(cwd, args) }
  const { row } = await service.inspect(id)
  assert.equal(row.blocker, null)
  assert.deepEqual(row.lastReferenceCommits, [])
  assert.equal(row.lastReferenceCommitTotal, 0)
  assert.equal(new Set([original, unrelated, tagged, head]).size, 4)
  assert.ok(calls.some(args => args.includes('--branches') && args.includes('--tags') && args.includes('--remotes')))
})

test('orchestration and environment starts respect reservations; pending mounts also keep folders', async () => {
  const environment = new EnvironmentManager({ statePath: join(root, 'environments.json'), backend: {} })
  environment.assertWorktreeAvailable = cwd => manager._assertWorktreeNotReclaiming({ cwd, mount: true })
  manager._environmentManager = environment
  const orchestration = Object.assign(Object.create(OrchestrationManager.prototype), { _sm: manager })
  await manager.withWorktreeReclaimLock(id, async () => {
    assert.throws(() => orchestration.createRun({ cwd: path }), /being reclaimed/)
    await assert.rejects(environment.create({ name: 'test', cwd: path }), /being reclaimed/)
    environment._environments.set('env', { cwd: path })
    assert.throws(() => manager.createSession({ cwd: '/workspace', environmentId: 'env' }), /being reclaimed/)
    environment._environments.clear()
  })
  let finish
  environment._create = () => new Promise(resolve => { finish = resolve })
  const pending = environment.create({ name: 'test', cwd: path })
  assert.equal(manager.worktreeInUse(id, path), true)
  assert.ok((await service.inspect(id)).row.blocker.includes('session'))
  finish(); await pending
  assert.equal(manager.worktreeInUse(id, path), false)
  environment._environments.set('stopped', { cwd: path, status: 'stopped' })
  assert.equal(manager.worktreeInUse(id, path), true)
})

test('restore and destroy wait for the reclaim session mutex', async () => {
  let restored, destroyed
  let didDestroy = false
  manager.destroySession = () => { didDestroy = true; return false }
  await manager.withWorktreeReclaimLock(id, async () => {
    restored = manager.retryFailedRestore(id)
    destroyed = manager.destroySessionLocked(id)
    let settled = false
    restored.then(() => { settled = true })
    destroyed.then(() => { settled = true })
    await slowCommand()
    assert.equal(settled, false)
  })
  assert.equal((await restored).code, 'FAILED_RESTORE_NOT_FOUND')
  await destroyed
  assert.equal(didDestroy, true)
  assert.equal(manager._locks.isLocked(id), false)
})

removalTest('HTTP disconnect during removal finishes Git and releases the reservation', async () => {
  const body = { action: 'remove', ...await removal() }
  let finished
  const done = new Promise(resolve => { finished = resolve })
  const originalRemove = service.remove.bind(service)
  service.remove = async (...args) => {
    try { return await originalRemove(...args) } finally { finished() }
  }
  const request = new PassThrough()
  Object.assign(request, { method: 'POST', url: '/api/worktrees/reclaim', headers: { authorization: 'Bearer owner' }, socket: { remoteAddress: '127.0.0.1' } })
  const response = { destroyed: false, writeHead() { assert.fail('disconnected client must receive no reply') }, end() { assert.fail('disconnected client must receive no reply') } }
  service.git = async (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      response.destroyed = true
      request.destroy()
      await slowCommand()
      assert.throws(() => manager.createSession({ cwd: path }), /being reclaimed/)
    }
    return asyncGit(cwd, args)
  }
  const server = {
    sessionManager: manager, _worktreeReclaimer: service, authRequired: true,
    _isTokenValid: token => token === 'owner',
    _validatePrimaryBearerAuth: WsServer.prototype._validatePrimaryBearerAuth,
  }
  createHttpHandler(server)(request, response)
  request.end(JSON.stringify(body))
  await done
  assert.equal(existsSync(path), false)
  assert.equal(existsSync(join(base, `.keep-${id}`)), false)
  assertReleased()
})

removalTest('CLI uses five-minute inspect/remove deadlines and reports unknown state on remove timeout', async () => {
  const deadlines = []
  const originalTimeout = AbortSignal.timeout
  const timeout = mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return originalTimeout(ms) })
  try {
    await runWorktreeReclaim(undefined, {}, cliDeps())
    assert.deepEqual(deadlines, [60_000])
    deadlines.length = 0
    const deps = cliDeps({ confirm: async () => true })
    const fetch = deps.fetchFn
    deps.fetchFn = async (url, init) => {
      if (JSON.parse(init.body).action === 'remove') throw new DOMException('timed out', 'TimeoutError')
      return fetch(url, init)
    }
    const result = await runWorktreeReclaim(id, {}, deps)
    assert.deepEqual(deadlines, [300_000, 300_000])
    assert.deepEqual(deps.calls, [{ action: 'inspect', id }])
    assert.ok(deps.messages.includes('Checking this folder can take a while.'))
    assert.ok(deps.messages.includes('Removing this folder can take a while.'))
    assert.equal(result.message, 'Chroxy server could not answer. Folder state is unknown. List it again.')
    kept()
  } finally { timeout.mock.restore() }
})

test('production runners stay responsive with slow du, lsof and Git executables', { skip: process.platform === 'win32' }, async () => {
  const bin = join(root, 'bin'); mkdirSync(bin)
  for (const name of ['du', 'lsof', 'git']) {
    // Marker lifetime is exactly the child command's lifetime. A blocked daemon
    // cannot observe it; an overdue timer after completion cannot fake a pass.
    writeFileSync(join(bin, name), `#!${process.execPath}
const { writeFileSync, unlinkSync } = require('node:fs')
const { execFile } = require('node:child_process')
const args = process.argv.slice(2)
const kind = ${JSON.stringify(name)} === 'git' && args.includes('remove') ? 'remove' : ${JSON.stringify(name)}
const marker = ${JSON.stringify(join(root, 'running-'))} + kind
const config = args.includes('config')
if (!config) writeFileSync(marker, '')
setTimeout(() => {
  const finish = (err, stdout = '', stderr = '') => {
    if (!config) unlinkSync(marker)
    process.stdout.write(stdout); process.stderr.write(stderr)
    process.exit(err ? (err.code || 1) : 0)
  }
  if (${JSON.stringify(name)} === 'lsof') return finish({ code: 1 })
  execFile(${JSON.stringify(name === 'git' ? GIT : '/usr/bin/du')}, args, { maxBuffer: 4 * 1024 * 1024, timeout: 10000 }, finish)
}, config ? 0 : 80)
`, { mode: 0o700 })
  }
  const driver = `
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { WorktreeReclaimer } from './src/worktree-reclaim.js'
import { SessionManager } from './src/session-manager.js'
import { SessionLockManager } from './src/session-lock.js'
const manager = Object.assign(Object.create(SessionManager.prototype), {
  _worktreeBase: ${JSON.stringify(base)}, _sessions: new Map(), _failedRestores: new Map(), _locks: new SessionLockManager(),
})
const service = new WorktreeReclaimer(manager)
let receipt
for (const action of ['list', 'inspect', 'remove']) {
  const seen = new Set()
  const timer = setInterval(() => {
    for (const kind of ['du', 'lsof', 'git', 'remove']) if (existsSync(${JSON.stringify(join(root, 'running-'))} + kind)) seen.add(kind)
  }, 1)
  try {
    const result = action === 'list' ? await service.list() : action === 'inspect' ? await service.inspect(${JSON.stringify(id)})
      : await service.remove({ id: ${JSON.stringify(id)}, receipt, confirmed: true })
    if (action === 'inspect') { assert.equal(result.row.blocker, null); receipt = result.receipt }
    if (action === 'remove') assert.equal(result.ok, true)
    for (const kind of action === 'list' ? ['du'] : action === 'inspect' ? ['du', 'lsof', 'git'] : ['du', 'lsof', 'git', 'remove']) {
      assert.ok(seen.has(kind), action + ': timer blocked during ' + kind)
    }
  } finally { clearInterval(timer) }
}
process.stdout.write('responsive\\n')
`
  const result = await exec(process.execPath, ['--import', './tests/_setup.mjs', '--input-type=module', '-e', driver], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024,
  })
  assert.ok(result.stdout.includes('responsive'))
})

for (const revokeAt of ['lock', 'check']) test(`inspect rechecks authority after ${revokeAt} and releases without a receipt`, async () => {
  let authorized = true
  let pending
  if (revokeAt === 'lock') {
    const release = await manager._locks.acquire(id)
    pending = service.inspect(id, () => authorized)
    authorized = false
    release()
  } else {
    service.checkProcesses = async () => { await slowCommand(); authorized = false }
    pending = service.inspect(id, () => authorized)
  }
  await assert.rejects(pending, /Not authorized/)
  assert.equal(service.receipts.size, 0)
  assertReleased()
})

test('CLI names a linked root in text and JSON, with no inspection', async () => {
  const link = join(root, 'linked-base'); symlinkSync(base, link); service.base = link
  for (const json of [false, true]) {
    const deps = cliDeps()
    assert.equal((await runWorktreeReclaim(undefined, { json }, deps)).ok, true)
    assert.deepEqual(deps.calls, [{ action: 'list' }])
    if (json) assert.equal(JSON.parse(deps.messages[0]).message, 'The worktrees folder is a link; not listed.')
    else assert.deepEqual(deps.messages, ['The worktrees folder is a link; not listed.'])
  }
})

test('Windows refuses to inspect or remove, before running Git, and still lists', async () => {
  service.platform = 'win32'
  service.git = () => assert.fail('must not run Git')
  const { row, receipt } = await service.inspect(id)
  assert.equal(row.blocker, 'Removing session folders is not supported on Windows yet. Folder kept.')
  await assert.rejects(service.remove({ id, receipt, confirmed: true }), /not supported on Windows/)
  assert.equal((await service.list()).rows[0].id, id)
  assert.equal(existsSync(path), true)
  assertReleased()
})

test('inspect process timeout keeps the folder and releases the reservation', async () => {
  const realRun = service.run
  service = new WorktreeReclaimer(manager, null, {
    git: asyncGit, platform: 'linux',
    run: (command, args) => command === 'lsof' ? slowCommand(10_000, { timeout: 50 }) : realRun(command, args),
  })
  const { row } = await service.inspect(id)
  assert.equal(row.blocker, 'Could not check processes. Folder kept.')
  kept()
  assertReleased()
})

for (const nested of ['registered', 'repository', 'pointer', 'bare']) removalTest(`walk refuses ignored nested ${nested} work`, async () => {
  const nestedPath = join(path, '.cache', 'deep', 'project')
  mkdirSync(join(path, '.cache', 'deep'), { recursive: true })
  if (nested === 'registered' || nested === 'pointer') {
    await asyncGit(repo, ['worktree', 'add', '--detach', nestedPath])
    if (nested === 'registered') await asyncGit(repo, ['worktree', 'lock', nestedPath])
    else {
      // A different repository's linked worktree is absent from the outer list.
      await asyncGit(repo, ['worktree', 'remove', nestedPath])
      const other = join(root, 'other'); mkdirSync(other)
      await asyncGit(other, ['clone', repo, '.'])
      await asyncGit(other, ['worktree', 'add', '--detach', nestedPath])
    }
    writeFileSync(join(nestedPath, 'precious'), 'unsaved work')
  } else {
    mkdirSync(nestedPath)
    await asyncGit(nestedPath, ['init', ...(nested === 'bare' ? ['--bare'] : [])])
  }
  const listing = await inspection()
  assert.ok((nested === 'registered' ? /registered worktree/ : nested === 'bare' ? /Nested bare/ : /Nested Git/).test(listing.rows[0].blocker), listing.rows[0].blocker)
  await assert.rejects(service.remove(await removal(listing, { confirmIgnored: true })), /registered worktree|Nested/)
  assert.equal(existsSync(nestedPath), true)
  kept()
})

removalTest('walk never enters an ignored directory link', async () => {
  const outside = join(root, 'outside'); mkdirSync(outside)
  await asyncGit(outside, ['init', '--bare'])
  mkdirSync(join(path, 'node_modules'))
  symlinkSync(outside, join(path, 'node_modules', 'external'))
  const listing = await inspection()
  assert.equal(listing.rows[0].blocker, null)
  assert.equal((await service.remove(await removal(listing, { confirmIgnored: true }))).ok, true)
  assert.equal(existsSync(join(outside, 'HEAD')), true)
})

for (const budget of [{ entries: 3 }, { milliseconds: 0 }]) removalTest(`walk budget refuses: ${JSON.stringify(budget)}`, async () => {
  mkdirSync(join(path, 'node_modules'))
  for (let n = 0; n < 10; n++) add(`node_modules/${n}`)
  service.walkBudget = budget
  const listing = await inspection()
  assert.ok(listing.rows[0].blocker?.includes('budget exceeded'), listing.rows[0].blocker)
  await assert.rejects(service.remove(await removal(listing, { confirmIgnored: true })), /budget exceeded/)
  kept()
})

removalTest('large ignored walk yields to a timer while inventorying and notices deep same-size edits', async () => {
  mkdirSync(join(path, 'node_modules', 'deep'), { recursive: true })
  for (let n = 0; n < 512; n++) add(`node_modules/deep/${n}`, 'A=1')
  let ticked = false
  const timer = setTimeout(() => { ticked = true }, 0)
  try {
    await folderEvidence(path, [{ name: 'node_modules/' }])
    assert.equal(ticked, true, 'walk blocked the event loop')
  } finally { clearTimeout(timer) }
  const listing = await inspection()
  assert.equal(listing.rows[0].blocker, null)
  add('node_modules/deep/0', 'B=2')
  await assert.rejects(service.remove(await removal(listing, { confirmIgnored: true })), /changed/)
  kept()
})

removalTest('final walk catches an ignored file edited after the first removal check', async () => {
  mkdirSync(join(path, '.cache')); add('.cache/draft', 'A=1')
  const listing = await inspection()
  let checks = 0
  service.checkProcesses = () => { if (++checks === 2) add('.cache/draft', 'B=2') }
  await assert.rejects(service.remove(await removal(listing, { confirmIgnored: true })), /changed/)
  kept()
})

for (const state of ['rebase-merge', 'rebase-apply', 'sequencer', 'MERGE_HEAD', 'MERGE_AUTOSTASH', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'autostash']) {
  removalTest(`private Git state refuses ${state} at inspection and final check`, async () => {
    const admin = (await asyncGit(path, ['rev-parse', '--absolute-git-dir'])).trim()
    const listing = await inspection()
    const statePath = join(admin, state)
    const create = () => {
      if (state.includes('-') || state === 'sequencer') mkdirSync(statePath)
      else writeFileSync(statePath, 'private state\n')
    }
    create()
    assert.ok((await inspection()).rows[0].blocker)
    rmSync(statePath, { recursive: true })
    let checks = 0
    service.checkProcesses = () => { if (++checks === 2) create() }
    await assert.rejects(service.remove(await removal(listing)), /Private Git state|unreadable/)
    kept()
  })
}

for (const ref of ['refs/worktree/save', 'refs/bisect/save', 'refs/rewritten/save']) removalTest(`private ref ${ref} refuses, including after inspection`, async () => {
  const head = (await asyncGit(path, ['rev-parse', 'HEAD'])).trim()
  const listing = await inspection()
  await asyncGit(path, ['update-ref', ref, head])
  assert.ok((await inspection()).rows[0].blocker?.includes('Private worktree refs'))
  await asyncGit(path, ['update-ref', '-d', ref])
  let checks = 0
  service.checkProcesses = async () => { if (++checks === 2) await asyncGit(path, ['update-ref', ref, head]) }
  await assert.rejects(service.remove(await removal(listing)), /Private worktree refs/)
  kept()
})

async function detachedCommit(text = 'private work') {
  add('tracked', text)
  await asyncGit(path, ['add', '--', 'tracked'])
  await asyncGit(path, ['commit', '-m', text])
  return (await asyncGit(path, ['rev-parse', 'HEAD'])).trim()
}

removalTest('missing HEAD history refuses, at inspection and final check', async () => {
  const admin = (await asyncGit(path, ['rev-parse', '--absolute-git-dir'])).trim()
  const listing = await inspection()
  let checks = 0
  service.checkProcesses = () => { if (++checks === 2) rmSync(join(admin, 'logs/HEAD')) }
  await assert.rejects(service.remove(await removal(listing)), /HEAD history is missing/)
  assert.ok((await inspection()).rows[0].blocker.includes('HEAD history is missing'))
  kept()
})

removalTest('a reftable repository refuses instead of hiding commits only HEAD history holds', async t => {
  const other = join(root, 'reftable-repo'); mkdirSync(other)
  try { await asyncGit(other, ['init', '--ref-format=reftable', '-b', 'main']) } catch { return t.skip('this Git has no reftable support') }
  await asyncGit(other, ['config', 'user.email', 'test@example.com'])
  await asyncGit(other, ['config', 'user.name', 'Test'])
  await asyncGit(other, ['commit', '--allow-empty', '-m', 'main'])
  const otherId = 'e'.repeat(32)
  const otherPath = join(base, otherId)
  await asyncGit(other, ['worktree', 'add', '--detach', otherPath, 'main'])
  await asyncGit(otherPath, ['commit', '--allow-empty', '-m', 'private work'])
  await asyncGit(otherPath, ['checkout', '--detach', 'main'])
  const admin = (await asyncGit(otherPath, ['rev-parse', '--absolute-git-dir'])).trim()
  const main = (await asyncGit(other, ['rev-parse', 'main'])).trim()
  // Git ignores logs/HEAD in this format, so neither leftover file may be trusted.
  for (const leftover of [null, '', `${'0'.repeat(40)} ${main} Test <test@example.com> 1 +0000\tcheckout\n`]) {
    if (leftover !== null) { mkdirSync(join(admin, 'logs'), { recursive: true }); writeFileSync(join(admin, 'logs/HEAD'), leftover) }
    const { row } = await service.inspect(otherId)
    assert.ok(row.blocker?.includes('reftable format'), String(row.blocker))
  }
  assert.equal(existsSync(otherPath), true)
})

test('real paused rebase autostash is kept', async () => {
  await asyncGit(path, ['switch', '-c', 'topic'])
  await detachedCommit('topic')
  writeFileSync(join(repo, 'tracked'), 'main conflict')
  await asyncGit(repo, ['add', '--', 'tracked'])
  await asyncGit(repo, ['commit', '-m', 'main conflict'])
  add('tracked', 'unsaved autostash')
  await assert.rejects(asyncGit(path, ['rebase', '--autostash', 'main']))
  const admin = (await asyncGit(path, ['rev-parse', '--absolute-git-dir'])).trim()
  assert.equal(existsSync(join(admin, 'rebase-merge/autostash')), true)
  assert.ok((await inspection()).rows[0].blocker)
  kept()
})

removalTest('a finished rebase that left AUTO_MERGE behind does not block removal', async () => {
  await asyncGit(path, ['switch', '-c', 'topic'])
  writeFileSync(join(path, 'topic-file'), 'topic')
  await asyncGit(path, ['add', '--', 'topic-file'])
  await asyncGit(path, ['commit', '-m', 'topic'])
  writeFileSync(join(repo, 'main-file'), 'main')
  await asyncGit(repo, ['add', '--', 'main-file'])
  await asyncGit(repo, ['commit', '-m', 'main'])
  await asyncGit(path, ['rebase', 'main'])
  const admin = (await asyncGit(path, ['rev-parse', '--absolute-git-dir'])).trim()
  // Not every Git version leaves the file, so make the leftover state certain.
  writeFileSync(join(admin, 'AUTO_MERGE'), await asyncGit(path, ['rev-parse', 'HEAD^{tree}']))
  assert.equal((await inspection()).rows[0].blocker, null)
})

removalTest('HEAD history commits losing their last reference need named confirmation, branches remain', async () => {
  const precious = await detachedCommit()
  await asyncGit(path, ['reset', '--hard', 'main'])
  const listing = await inspection()
  assert.equal(listing.rows[0].blocker, null)
  assert.deepEqual(listing.rows[0].lastReferenceCommits, [precious])
  assert.equal(listing.rows[0].lastReferenceCommitTotal, 1)
  await assert.rejects(service.remove(await removal(listing)), /Confirm commits/)
  kept()
  let prompted = false
  const deps = cliDeps({ confirm: async question => { prompted = true; assert.ok(question.includes(precious)); assert.ok(question.includes('1 commits')); return true } })
  assert.equal((await runWorktreeReclaim(id, {}, deps)).ok, true)
  assert.equal(prompted, true)
  assert.ok(deps.messages.some(m => m.includes('private Git history is gone')))
  assert.equal((await asyncGit(repo, ['rev-parse', '--verify', 'main'])).trim().length, 40)
})

removalTest('current detached HEAD can be confirmed; new reflog work after inspection cannot', async () => {
  const precious = await detachedCommit()
  const listing = await inspection()
  assert.deepEqual(listing.rows[0].lastReferenceCommits, [precious])
  assert.equal(listing.rows[0].blocker, null)
  await detachedCommit('later work')
  await asyncGit(path, ['reset', '--hard', precious])
  await assert.rejects(service.remove(await removal(listing, { confirmHistory: true })), /changed/)
  kept()
})

removalTest('last-reference display caps at 100 but the real Git total is 105', async () => {
  const tree = (await asyncGit(path, ['rev-parse', 'HEAD^{tree}'])).trim()
  let head = (await asyncGit(path, ['rev-parse', 'HEAD'])).trim()
  for (let n = 0; n < 105; n++) head = (await asyncGit(repo, ['commit-tree', tree, '-p', head, '-m', `private ${n}`])).trim()
  await asyncGit(path, ['reset', '--hard', head])
  const listing = await inspection()
  assert.equal(listing.rows[0].blocker, null)
  assert.equal(listing.rows[0].lastReferenceCommitTotal, 105)
  assert.equal(listing.rows[0].lastReferenceCommits.length, 100)
})

removalTest('unreadable private Git history refuses', async () => {
  const original = service.git
  service.git = (cwd, args) => { if (args[0] === 'rev-list' && args[1] === '--count') throw Object.assign(new Error('cannot read history'), { code: 'EACCES' }); return original(cwd, args) }
  assert.ok((await inspection()).rows[0].blocker?.includes('unreadable'))
  kept()
})

removalTest('OS path comparison preserves alias/.., missing descendants and native letter case', async t => {
  mkdirSync(join(path, 'child'))
  const alias = join(root, 'alias'); symlinkSync(join(path, 'child'), alias)
  const spelling = alias + '/..'
  assert.equal(worktreeContains(path, spelling), true)
  assert.equal(worktreeContains(path, spelling + '/future/nested'), true)
  manager._sessions.set('alias-user', { cwd: spelling })
  assert.equal(manager.worktreeInUse(id, path), true)
  manager._sessions.clear()
  await manager.withWorktreeReclaimLock(id, async () => {
    assert.throws(() => manager._assertWorktreeNotReclaiming({ cwd: spelling }), /being reclaimed/)
    assert.throws(() => manager._assertWorktreeNotReclaiming({ restoreWorktreePath: spelling + '/future' }), /being reclaimed/)
  })
  if (existsSync(path.toUpperCase())) assert.equal(worktreeContains(path, path.toUpperCase()), true)
  else t.diagnostic('case-sensitive filesystem: native case alias not applicable')
  const loop = join(root, 'loop'); symlinkSync(loop, loop)
  assert.throws(() => worktreeContains(path, loop), /ELOOP/)
  await manager.withWorktreeReclaimLock(id, async () => {
    assert.doesNotThrow(() => manager._assertWorktreeNotReclaiming({ cwd: loop }))
    writeFileSync(join(root, 'not-directory'), '')
    assert.doesNotThrow(() => manager._assertWorktreeNotReclaiming({ cwd: join(root, 'not-directory/child') }))
  })
})

for (const mount of ['ancestor', 'descendant', 'same', 'root']) removalTest(`environment ${mount} mount overlaps in both directions, pending and existing`, async () => {
  const cwd = mount === 'root' ? '/' : mount === 'ancestor' ? root : mount === 'same' ? path : join(path, 'future')
  const environment = new EnvironmentManager({ statePath: join(root, 'envs.json'), backend: {} })
  environment.assertWorktreeAvailable = cwd => manager._assertWorktreeNotReclaiming({ cwd, mount: true })
  manager._environmentManager = environment
  await manager.withWorktreeReclaimLock(id, async () => {
    await assert.rejects(environment.create({ name: 'blocked', cwd }), /being reclaimed/)
  })
  environment._environments.set('stopped', { cwd, status: 'stopped' })
  assert.equal(manager.worktreeInUse(id, path), true)
  environment._environments.clear()
  let finish
  environment._create = () => new Promise(resolve => { finish = resolve })
  const pending = environment.create({ name: 'pending', cwd })
  assert.equal(manager.worktreeInUse(id, path), true)
  finish(); await pending
})

test('hardened runner authorizes after async preparation and before starting Git', async () => {
  let allowed = true, ticks = 0
  const timer = setInterval(() => { ticks++; allowed = false }, 0)
  try {
    await assert.rejects(execFileWithGitConfig(GIT, ['-C', repo, 'worktree', 'remove', path], { encoding: 'utf8', timeout: 10_000 }, () => {
      assert.ok(ticks > 0, 'authorization ran before async configuration reads')
      if (!allowed) throw new Error('revoked during config')
    }), /revoked during config/)
  } finally { clearInterval(timer) }
  kept()
})

removalTest('reclaim carries immediate authorization hooks to move and remove', async () => {
  const listing = await inspection()
  let authorized = true, starts = 0
  service.git = async (cwd, args, options, beforeSpawn) => {
    if (args[0] === 'worktree' && ['move', 'remove'].includes(args[1])) {
      assert.equal(typeof beforeSpawn, 'function')
      starts++
      if (args[1] === 'remove') authorized = false
      beforeSpawn()
    }
    return asyncGit(cwd, args)
  }
  const result = await service.remove(await removal(listing), () => authorized)
  assert.equal(result.ok, false)
  assert.equal(starts, 2)
  assert.equal(existsSync(path), false)
  assert.equal(existsSync(join(base, `.removing-${id}`)), true)
})

removalTest('sign-in revoked while Git refuses the removal leaves the folder under its removing name', async () => {
  const listing = await inspection()
  const renamed = join(base, `.removing-${id}`)
  let authorized = true
  service.git = async (cwd, args, options, beforeSpawn) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      authorized = false
      throw Object.assign(new Error('refused'), { code: 1 })
    }
    beforeSpawn?.()
    return asyncGit(cwd, args)
  }
  const result = await service.remove(await removal(listing), () => authorized)
  assert.equal(result.ok, false)
  assert.ok(result.message.includes(renamed), result.message)
  assert.equal(existsSync(join(renamed, 'tracked')), true)
  assert.equal(existsSync(path), false)
})

test('list is empty before the first session worktree exists', async () => {
  rmSync(base, { recursive: true })
  assert.deepEqual(await service.list(), { rows: [] })
  writeFileSync(base, 'not a folder')
  await assert.rejects(service.list())
  // The base itself can't be looked up: that must not read as "no folders".
  // Windows reports a plain file in the path as missing, so this half can't be shown there.
  if (process.platform === 'win32') return
  service.base = join(base, 'worktrees')
  await assert.rejects(service.list(), { code: 'ENOTDIR' })
})

for (const outcome of ['killed', 'partial', 'normal']) removalTest(`quarantine survives ${outcome} removal and reports the exact recovery path`, async () => {
  const listing = await inspection()
  const renamed = join(base, `.removing-${id}`)
  service.git = async (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      assert.equal(args.at(-1), renamed)
      assert.equal(existsSync(path), false)
      assert.equal(existsSync(join(renamed, 'tracked')), true)
      if (outcome === 'partial') rmSync(join(renamed, 'tracked'))
      throw Object.assign(new Error('interrupted'), outcome === 'killed' ? { signal: 'SIGKILL', killed: true } : { code: 1 })
    }
    return asyncGit(cwd, args)
  }
  const result = await service.remove(await removal(listing))
  assert.equal(result.ok, false)
  const expected = outcome === 'normal' ? path : renamed
  assert.ok(result.message.includes(expected), result.message)
  assert.equal(existsSync(expected), true)
  assert.equal(existsSync(join(base, `.keep-${id}`)), true)
  if (outcome !== 'normal') {
    const row = (await service.list()).rows.find(r => r.id === `.removing-${id}`)
    assert.ok(row.blocker.includes('Interrupted removal'))
    const deps = cliDeps()
    assert.equal((await runWorktreeReclaim(undefined, {}, deps)).ok, true)
    assert.ok(deps.messages.includes(`Folder: ${JSON.stringify(renamed)}`))
    await assert.rejects(service.inspect(row.id), /server list/)
    const restarted = Object.assign(Object.create(SessionManager.prototype), { _worktreeBase: base })
    assert.throws(() => restarted._assertWorktreeNotReclaiming({ cwd: renamed }), /Interrupted/)
    assert.throws(() => restarted._assertWorktreeNotReclaiming({ restoreWorktreePath: renamed }), /Interrupted/)
    const plan = planRepoGc(repo)
    assert.equal(plan.items.find(i => i.path === renamed).action, 'skip')
    const swept = sweepOrphanChroxyWorktrees({ worktreeBase: base, liveSessionIds: new Set() })
    assert.equal(swept.scanned, 0)
    assert.equal(existsSync(renamed), true)
    manager._sessions.set('other', { cwd: renamed })
    assert.equal(manager.worktreeInUse('other-id', renamed), true)
  }
})

removalTest('an orphan remover can only delete the renamed folder, never a restarted session folder', async () => {
  const listing = await inspection()
  const renamed = join(base, `.removing-${id}`)
  const removed = []
  service.git = async (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      // Model restart after move: the old session-id path may be reused safely.
      await asyncGit(repo, ['worktree', 'add', '--detach', path])
      add('new-session-work', 'must survive')
      removed.push(args.at(-1))
    }
    return asyncGit(cwd, args)
  }
  const result = await service.remove(await removal(listing))
  assert.equal(result.ok, true)
  assert.deepEqual(removed, [renamed])
  assert.equal(readFileSync(join(path, 'new-session-work'), 'utf8'), 'must survive')
})

removalTest('GC preserves interrupted names, even missing registrations during repo-wide prune', async () => {
  const renamed = join(base, `.removing-${id}`)
  await asyncGit(repo, ['worktree', 'move', path, renamed])
  rmSync(renamed, { recursive: true })
  const gone = join(root, 'gone')
  await asyncGit(repo, ['worktree', 'add', '--detach', gone])
  rmSync(gone, { recursive: true })
  const plan = planRepoGc(repo)
  assert.equal(plan.items.find(i => i.path === renamed).action, 'skip')
  const result = applyPlan(repo, plan)
  assert.ok(result.every(r => !r.ok))
  assert.ok((await asyncGit(repo, ['worktree', 'list', '--porcelain'])).includes(renamed))
})

test('retention report lists interrupted removals separately without inventing session ids', async () => {
  // The report's synthetic filesystem seam keeps its normal config root untouched.
  const renamed = `.removing-${id}`
  let reads = 0
  const report = collectWorktreeGc({ sessions: true }, {
    lstat: () => ({ isDirectory: () => true, isFile: () => false }),
    opendir: () => ({ readSync: () => reads++ ? null : { name: renamed }, closeSync() {} }),
  })
  assert.deepEqual(report.sessions, [])
  assert.deepEqual(report.interruptedRemovals, [`worktrees/${renamed}`])
})

for (const late of [false, true]) removalTest(`scheduled cwd keeps the folder (late: ${late})`, async () => {
  const tasks = []
  manager.scheduledTaskStore = { list: () => tasks, unreadableCount: () => 0 }
  const listing = await inspection()
  if (late) {
    let checks = 0
    service.checkProcesses = () => { if (++checks === 2) tasks.push({ enabled: false, target: { cwd: join(path, 'future') } }) }
  } else tasks.push({ enabled: false, target: { cwd: join(path, 'future') } })
  await assert.rejects(service.remove(await removal(listing)), /session or orchestration/)
  kept()
})

test('unreadable scheduled tasks fail closed', async () => {
  manager.scheduledTaskStore = { unreadableCount: () => 1, list: () => [] }
  assert.ok((await inspection()).rows[0].blocker?.includes('Scheduled tasks are unreadable'))
  kept()
})

test('real orphaned removal after parent death cannot delete a new session folder', { skip: process.platform === 'win32' }, async () => {
  const ready = join(root, 'orphan-ready'), release = join(root, 'orphan-release'), done = join(root, 'orphan-done')
  const remover = `
const fs = require('node:fs')
const { execFile } = require('node:child_process')
fs.writeFileSync(${JSON.stringify(ready)}, '')
const deadline = setTimeout(() => process.exit(2), 20000)
const poll = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(release)})) return
  clearInterval(poll)
  execFile(${JSON.stringify(GIT)}, ['-C', ${JSON.stringify(repo)}, 'worktree', 'remove', ${JSON.stringify(join(base, `.removing-${id}`))}], { timeout: 10000 }, err => {
    clearTimeout(deadline)
    fs.writeFileSync(${JSON.stringify(done)}, err ? 'failed' : 'removed')
  })
}, 10)
`
  const parentSource = `
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { WorktreeReclaimer } from './src/worktree-reclaim.js'
import { SessionManager } from './src/session-manager.js'
import { SessionLockManager } from './src/session-lock.js'
const exec = promisify(execFile)
const manager = Object.assign(Object.create(SessionManager.prototype), {
  _worktreeBase: ${JSON.stringify(base)}, _sessions: new Map(), _failedRestores: new Map(), _locks: new SessionLockManager(),
})
const git = async (cwd, args, options, hook) => {
  hook?.()
  if (args[0] === 'worktree' && args[1] === 'remove') {
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(remover)}], { stdio: 'ignore' })
    return new Promise((resolve, reject) => { child.on('exit', code => code === 0 ? resolve('') : reject(new Error('failed'))); child.on('error', reject) })
  }
  return (await exec(${JSON.stringify(GIT)}, ['-C', cwd, ...args], { timeout: 10000 })).stdout
}
const service = new WorktreeReclaimer(manager, null, { git, checkProcesses: () => {} })
const { receipt } = await service.inspect(${JSON.stringify(id)})
await service.remove({ id: ${JSON.stringify(id)}, receipt, confirmed: true })
`
  const parent = spawn(process.execPath, ['--import', './tests/_setup.mjs', '--input-type=module', '-e', parentSource], { stdio: ['ignore', 'ignore', 'pipe'] })
  let errors = ''
  parent.stderr.on('data', data => { errors += data })
  const ended = once(parent, 'exit')
  const waitFor = async file => {
    const deadline = Date.now() + 30_000
    while (!existsSync(file)) {
      assert.ok(Date.now() < deadline, `orphan marker missing: ${file}; ${errors}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  try {
    await waitFor(ready)
    parent.kill('SIGKILL')
    await ended
    assert.equal(existsSync(path), false)
    await asyncGit(repo, ['worktree', 'add', '--detach', path])
    add('new-session-work', 'survives orphan')
    writeFileSync(release, '')
    await waitFor(done)
    assert.equal(readFileSync(done, 'utf8'), 'removed')
    assert.equal(readFileSync(join(path, 'new-session-work'), 'utf8'), 'survives orphan')
  } finally {
    writeFileSync(release, '')
    if (parent.exitCode === null && parent.signalCode === null) { parent.kill('SIGKILL'); await ended }
    // Settle the orphan before temporary-repo teardown, even if an assertion fails.
    if (existsSync(ready)) await waitFor(done)
  }
})

removalTest('a normal refusal with ignored content never retries or forces removal', async () => {
  add('.env')
  const listing = await inspection()
  let attempts = 0, forced = false
  service.git = async (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      attempts++
      forced ||= args.includes('--force')
      throw Object.assign(new Error('ordinary Git refusal'), { code: 1 })
    }
    return asyncGit(cwd, args)
  }
  const result = await service.remove(await removal(listing, { confirmIgnored: true }))
  assert.equal(result.ok, false)
  assert.equal(attempts, 1)
  assert.equal(forced, false)
  kept()
})

removalTest('the old oid in the oldest retained HEAD reflog entry is included', async () => {
  const precious = await detachedCommit('old reflog value')
  await asyncGit(path, ['reset', '--hard', 'main'])
  const admin = (await asyncGit(path, ['rev-parse', '--absolute-git-dir'])).trim()
  const log = join(admin, 'logs/HEAD')
  const last = readFileSync(log, 'utf8').trimEnd().split('\n').at(-1)
  writeFileSync(log, last + '\n')
  const listing = await inspection()
  assert.equal(listing.rows[0].blocker, null)
  assert.deepEqual(listing.rows[0].lastReferenceCommits, [precious])
})

removalTest('malformed private HEAD reflog is kept', async () => {
  const admin = (await asyncGit(path, ['rev-parse', '--absolute-git-dir'])).trim()
  writeFileSync(join(admin, 'logs/HEAD'), 'unreadable history\n')
  assert.ok((await inspection()).rows[0].blocker?.includes('unreadable'))
  kept()
})

removalTest('a killed move that finished its rename reports the interrupted path', async () => {
  const listing = await inspection()
  service.git = async (cwd, args) => {
    const output = await asyncGit(cwd, args)
    if (args[0] === 'worktree' && args[1] === 'move') throw Object.assign(new Error('move reply lost'), { killed: true, signal: 'SIGKILL' })
    return output
  }
  const result = await service.remove(await removal(listing))
  const renamed = join(base, `.removing-${id}`)
  assert.equal(result.ok, false)
  assert.ok(result.message.includes(renamed))
  assert.equal(existsSync(renamed), true)
  assert.equal(existsSync(path), false)
})

for (const limit of ['bytes', 'entries']) removalTest(`private HEAD history ${limit} limit keeps the folder`, async () => {
  const admin = (await asyncGit(path, ['rev-parse', '--absolute-git-dir'])).trim()
  const log = join(admin, 'logs/HEAD')
  const line = readFileSync(log, 'utf8').split('\n')[0]
  writeFileSync(log, limit === 'bytes' ? line + 'x'.repeat(4 * 1024 * 1024) + '\n' : (line + '\n').repeat(10_001))
  const listing = await inspection()
  assert.ok(listing.rows[0].blocker?.includes('too large'), listing.rows[0].blocker)
  await assert.rejects(service.remove(await removal(listing)), /too large/)
  kept()
})

removalTest('a linked private HEAD log refuses without following it', async () => {
  const admin = (await asyncGit(path, ['rev-parse', '--absolute-git-dir'])).trim()
  const log = join(admin, 'logs/HEAD'), outside = join(root, 'saved-reflog')
  renameSync(log, outside); symlinkSync(outside, log)
  assert.ok((await inspection()).rows[0].blocker?.includes('unreadable'))
  assert.equal(existsSync(outside), true)
  kept()
})

test('GC execution also preserves an interrupted folder in a previously prepared plan', async () => {
  const renamed = join(base, `.removing-${id}`)
  await asyncGit(repo, ['worktree', 'move', path, renamed])
  const reason = 'old writer (pid 999999)'
  await asyncGit(repo, ['worktree', 'lock', '--reason', reason, renamed])
  const result = applyPlan(repo, { items: [{ path: renamed, action: 'remove', locked: true, lockReason: reason, pid: 999999 }] }, {
    kill: () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) },
  })
  assert.equal(result[0].ok, false)
  assert.equal(existsSync(join(renamed, 'tracked')), true)
})
