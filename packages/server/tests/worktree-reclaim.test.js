import { test, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, realpathSync, openSync, closeSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { WorktreeReclaimer, assertNoWorktreeProcesses } from '../src/worktree-reclaim.js'
import { SessionManager } from '../src/session-manager.js'
import { SessionLockManager } from '../src/session-lock.js'
import { OrchestrationManager } from '../src/orchestration/orchestration-manager.js'
import { runWorktreeReclaim } from '../src/cli/worktree-reclaim-cmd.js'
import { createHttpHandler } from '../src/http-routes.js'
import { WsServer } from '../src/ws-server.js'
import { EnvironmentManager } from '../src/environment-manager.js'
import { GIT } from '../src/git.js'

let root, repo, base, path, manager, service
const id = 'a'.repeat(32)
const git = (cwd, args) => execFileSync(GIT, ['-C', cwd, ...args], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
const add = (name, text = 'data') => writeFileSync(join(path, name), text)
const exec = promisify(execFile)
const asyncGit = async (cwd, args) => (await exec(GIT, ['-C', cwd, ...args], { encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })).stdout
const inspection = async () => { const { row, receipt } = await service.inspect(id); return { rows: [row], receipt } }
const removal = async (listing, extra = {}) => ({ id, receipt: (listing || await inspection()).receipt, confirmed: true, ...extra })
const kept = () => { assert.equal(existsSync(path), true); assert.equal(existsSync(join(base, `.keep-${id}`)), true) }

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-reclaim-')))
  repo = join(root, 'repo'); base = join(root, 'worktrees'); path = join(base, id)
  mkdirSync(repo); mkdirSync(base)
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.name', 'Test'])
  git(repo, ['config', 'user.email', 'test@example.invalid'])
  git(repo, ['config', 'gc.auto', '0'])
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.cache/\n.env\n')
  writeFileSync(join(repo, 'tracked'), 'original\n')
  git(repo, ['add', '--', '.gitignore', 'tracked'])
  git(repo, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'initial'])
  git(repo, ['worktree', 'add', '--detach', path])
  writeFileSync(join(base, `.keep-${id}`), 'keep\n')
  // Real production locking/occupancy/creation methods, without booting providers,
  // restore timers, persistence or any daemon. All state belongs to this fixture.
  manager = Object.assign(Object.create(SessionManager.prototype), {
    _worktreeBase: base, _sessions: new Map(), _failedRestores: new Map(), _locks: new SessionLockManager(),
  })
  service = new WorktreeReclaimer(manager, null, { git: asyncGit, checkProcesses: () => {} })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('lists size and modification time; removes a clean folder and then its marker', async () => {
  const light = await service.list()
  assert.equal(light.rows[0].check, 'Not checked yet')
  assert.equal(light.receipt, undefined)
  const listing = await inspection()
  assert.equal(listing.rows[0].blocker, null)
  assert.ok(listing.rows[0].sizeKib > 0)
  assert.ok(Date.parse(listing.rows[0].modifiedAt))
  assert.deepEqual(await service.remove(await removal(listing)), { ok: true, message: 'Folder removed. Branches kept.' })
  assert.equal(existsSync(path), false)
  assert.equal(existsSync(join(base, `.keep-${id}`)), false)
  assert.equal(git(repo, ['worktree', 'list', '--porcelain']).includes(path), false)
})

for (const [name, change, finding] of [
  ['modified', () => add('tracked', 'edit'), 'tracked files'],
  ['untracked', () => add('new-file'), 'untracked files'],
  ['assume unchanged', () => { git(path, ['update-index', '--assume-unchanged', 'tracked']); add('tracked', 'hidden') }, 'hidden from status'],
  ['skip worktree', () => { git(path, ['update-index', '--skip-worktree', 'tracked']); add('tracked', 'hidden') }, 'hidden from status'],
  ['populated submodule', () => { const head = git(repo, ['rev-parse', 'HEAD']).trim(); git(path, ['update-index', '--add', '--cacheinfo', `160000,${head},sub`]); git(path, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'gitlink']); git(path, ['branch', 'gitlink-saved']); mkdirSync(join(path, 'sub')); add('sub/secret') }, 'submodule'],
  ['unreachable commit', () => { add('tracked', 'detached'); git(path, ['add', '--', 'tracked']); git(path, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'detached']) }, 'no branch'],
]) test(`refuses ${name}, even with ignored confirmation`, async () => {
  change()
  const listing = await inspection()
  assert.ok(listing.rows[0].blocker?.includes(finding), `Expected ${name} to block removal; got ${listing.rows[0].blocker}`)
  await assert.rejects(service.remove(await removal(listing, { confirmIgnored: true })))
  kept()
})

test('unreadable git state fails closed', async () => {
  service.git = (cwd, args) => { if (args.includes('ls-files')) throw new Error('unreadable'); return git(cwd, args) }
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
    git(repo, ['worktree', 'move', path, join(root, 'outside')]); symlinkSync(join(root, 'outside'), path)
  } else {
    const link = join(root, 'linked-base'); symlinkSync(base, link); service.base = link
    assert.deepEqual(await service.list(), { rows: [], message: 'The worktrees folder is a link; not listed.' })
    return
  }
  const listing = await inspection()
  await assert.rejects(service.remove(await removal(listing)))
  kept()
})

test('refuses an unregistered directory or a pointer claiming another repository', async () => {
  const listing = await inspection()
  git(repo, ['worktree', 'remove', path]); mkdirSync(path)
  await assert.rejects(service.remove(await removal(listing)), /unreadable|registration/)
  // The registration still names the original repo; a pointer to a second
  // repo's admin directory must not permit a claimed ownership swap.
  rmSync(path, { recursive: true }); git(repo, ['worktree', 'add', '--detach', path])
  const other = join(root, 'other'); mkdirSync(other); git(other, ['init'])
  writeFileSync(join(path, '.git'), `gitdir: ${join(other, '.git/worktrees/fake')}\n`)
  assert.ok((await inspection()).rows[0].blocker)
  kept()
})

test('ignored-only removal requires folder confirmation and lists every ignored root with sizes', async () => {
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

test('refuses content appearing after listing and during final checks', async () => {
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

test('refuses an ignored inventory change after confirmation', async () => {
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

test('names local-only commits and preserves their branches after removal', async () => {
  git(path, ['switch', '-c', 'local-work'])
  add('tracked', 'saved locally'); git(path, ['add', '--', 'tracked']); git(path, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'local work'])
  const head = git(path, ['rev-parse', 'HEAD']).trim()
  const listing = await inspection()
  assert.ok(listing.rows[0].localOnlyCommits.some(e => e.commit === head && e.branches.includes('local-work')))
  assert.equal((await service.remove(await removal(listing))).ok, true)
  assert.equal(git(repo, ['rev-parse', 'local-work']).trim(), head)
})

test('reports partial removal state and leaves retention marker on failure', async () => {
  const listing = await inspection()
  service.git = (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') { git(cwd, args); throw new Error('post-remove failure') }
    return git(cwd, args)
  }
  const result = await service.remove(await removal(listing))
  assert.equal(result.ok, false)
  assert.equal(result.message, 'Removal failed. Folder absent; registration absent; retention marker present. Branches kept.')
  assert.equal(existsSync(join(base, `.keep-${id}`)), true)
})

test('reports a failed non-forced removal without deleting its marker', async () => {
  const listing = await inspection()
  service.git = (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') { assert.equal(args.includes('--force'), false); throw new Error('failed') }
    return git(cwd, args)
  }
  const result = await service.remove(await removal(listing))
  assert.equal(result.message, 'Removal failed. Folder present; registration present; retention marker present. Branches kept.')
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
  try { execFileSync('lsof', ['-v'], { stdio: 'pipe' }) } catch (err) {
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

test('CLI default No, noninteractive refusal, and explicit Yes for ignored-only worktrees', async () => {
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

test('production hardened git path removes a clean temporary worktree', async () => {
  service = new WorktreeReclaimer(manager, null, { checkProcesses: () => {} })
  const listing = await inspection()
  assert.equal(listing.rows[0].blocker, null)
  assert.equal((await service.remove(await removal(listing))).ok, true)
})

for (const dirty of [false, true]) test(`forced fallback rechecks ignored-only state (late untracked: ${dirty})`, async () => {
  mkdirSync(join(path, 'node_modules')); add('node_modules/a')
  const listing = await inspection()
  let nonForced = 0, forced = 0
  service.git = (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      if (!args.includes('--force')) {
        nonForced++
        if (dirty) add('late-unsaved')
        throw new Error('Git requires force')
      }
      forced++
    }
    return git(cwd, args)
  }
  const result = await service.remove(await removal(listing, { confirmIgnored: true }))
  assert.equal(nonForced, 1)
  assert.equal(forced, dirty ? 0 : 1)
  assert.equal(result.ok, !dirty)
  if (dirty) kept()
})

test('even an ignored-only folder uses non-forced removal when Git allows it', async () => {
  mkdirSync(join(path, 'node_modules')); add('node_modules/a')
  const listing = await inspection()
  service.git = (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') assert.equal(args.includes('--force'), false)
    return git(cwd, args)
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

test('a folder swapped for a symlink during the final strict scan is kept', async () => {
  const listing = await inspection()
  const parked = join(root, 'parked')
  let scans = 0
  service.git = (cwd, args) => {
    const output = git(cwd, args)
    if (args[0] === 'ls-files' && args[1] === '-s' && ++scans === 2) {
      renameSync(path, parked); symlinkSync(parked, path)
    }
    return output
  }
  await assert.rejects(service.remove(await removal(listing)), /linked or unreadable/)
  assert.equal(existsSync(join(parked, 'tracked')), true)
  kept()
})

test('marker failure reports that the folder is gone without claiming full success', async () => {
  rmSync(join(base, `.keep-${id}`)); mkdirSync(join(base, `.keep-${id}`))
  const result = await service.remove(await removal())
  assert.deepEqual(result, { ok: false, message: 'Folder removed. Retention marker could not be removed.' })
  assert.equal(existsSync(path), false)
  assert.equal(existsSync(join(base, `.keep-${id}`)), true)
})

test('a new ignored root appearing during the final check requires fresh confirmation', async () => {
  mkdirSync(join(path, 'node_modules')); add('node_modules/a')
  const listing = await inspection()
  let checks = 0
  service.checkProcesses = () => { if (++checks === 2) add('.env') }
  await assert.rejects(service.remove(await removal(listing, { confirmIgnored: true })), /changed/)
  kept()
})

test('a lost removal reply reports unknown state, even if the server removed the folder', async () => {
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

for (const action of ['list', 'inspect', 'remove']) test(`${action} yields to timers during slow commands`, async () => {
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

test('session creation stays refused across async size, process, Git checks and removal', async () => {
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

for (const outcome of ['success', 'refusal', 'throw', 'timeout']) test(`removal releases reservation after ${outcome}`, async () => {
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

test('only folder removal gets the 30 minute limit, so a big folder is not stopped halfway', async () => {
  const request = await removal()
  const limits = []
  service.git = async (cwd, args, options) => {
    limits.push([args[1] === 'remove', options?.timeout])
    return asyncGit(cwd, args)
  }
  assert.equal((await service.remove(request)).ok, true)
  assert.deepEqual(limits.filter(([removing]) => removing), [[true, 30 * 60_000]])
  assert.ok(limits.filter(([removing]) => !removing).every(([, timeout]) => timeout === undefined))
})

test('two removals and an inspect cannot overlap, including while awaiting the session mutex', async () => {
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
  git(repo, ['worktree', 'add', '--detach', join(base, second)])
  const { row, receipt } = await service.inspect(id)
  assert.equal(row.id, id)
  assert.equal(service.receipts.get(receipt).id, id)
  assert.equal((await service.list()).receipt, undefined)
  await assert.rejects(service.remove({ id: second, receipt, confirmed: true }), /fresh inspection/)
  assert.equal(existsSync(join(base, second)), true)
  assertReleased()
})

test('local-only commits exclude other branches, remotes and tags; only HEAD containment is queried', async () => {
  const original = git(path, ['rev-parse', 'HEAD']).trim()
  git(repo, ['update-ref', 'refs/remotes/fixture/main', original])
  git(repo, ['switch', '-c', 'unrelated'])
  writeFileSync(join(repo, 'tracked'), 'unrelated')
  git(repo, ['add', '--', 'tracked']); git(repo, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'unrelated'])
  const unrelated = git(repo, ['rev-parse', 'HEAD']).trim()
  git(path, ['switch', '-c', 'chosen'])
  add('tracked', 'tagged'); git(path, ['add', '--', 'tracked']); git(path, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'tagged'])
  const tagged = git(path, ['rev-parse', 'HEAD']).trim()
  git(path, ['tag', 'saved-tag'])
  add('tracked', 'chosen'); git(path, ['add', '--', 'tracked']); git(path, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'chosen'])
  const head = git(path, ['rev-parse', 'HEAD']).trim()
  const calls = []
  service.git = async (cwd, args) => { calls.push(args); return asyncGit(cwd, args) }
  const { row } = await service.inspect(id)
  assert.equal(row.blocker, null)
  assert.deepEqual(row.localOnlyCommits, [{ commit: head, branches: ['chosen'] }])
  assert.ok(!row.localOnlyCommits.some(entry => [original, unrelated, tagged].includes(entry.commit)))
  assert.equal(calls.filter(args => args[0] === 'log').length, 1)
  assert.deepEqual(calls.find(args => args[0] === 'log'), ['log', '--format=%H', '--max-count=101', 'HEAD', '--not', '--remotes', '--tags'])
  assert.deepEqual(calls.filter(args => args[0] === 'for-each-ref'), [['for-each-ref', '--contains=HEAD', '--format=%(refname:short)', 'refs/heads/']])
})

test('local-only commit output is capped at 100 with an explicit truncation flag', async () => {
  service.git = async (cwd, args) => args[0] === 'log' ? Array.from({ length: 101 }, (_, i) => String(i).padStart(40, '0')).join('\n') : asyncGit(cwd, args)
  const { row } = await service.inspect(id)
  assert.equal(row.blocker, null)
  assert.equal(row.localOnlyCommits.length, 100)
  assert.equal(row.localOnlyCommitsTruncated, true)
})

test('orchestration and environment starts respect reservations; pending mounts also keep folders', async () => {
  const environment = new EnvironmentManager({ statePath: join(root, 'environments.json'), backend: {} })
  environment.assertWorktreeAvailable = cwd => manager._assertWorktreeNotReclaiming({ cwd })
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

test('HTTP disconnect during removal finishes Git and releases the reservation', async () => {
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

test('CLI uses five-minute inspect/remove deadlines and reports unknown state on remove timeout', async () => {
  const deadlines = []
  const originalTimeout = AbortSignal.timeout
  const timeout = mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return originalTimeout(ms) })
  try {
    await runWorktreeReclaim(undefined, {}, cliDeps())
    assert.deepEqual(deadlines, [10_000])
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

test('inspect process timeout keeps the folder and releases the reservation', async () => {
  const realRun = service.run
  service = new WorktreeReclaimer(manager, null, {
    git: asyncGit,
    run: (command, args) => command === 'lsof' ? slowCommand(10_000, { timeout: 50 }) : realRun(command, args),
  })
  const { row } = await service.inspect(id)
  assert.equal(row.blocker, 'Could not check processes. Folder kept.')
  kept()
  assertReleased()
})
