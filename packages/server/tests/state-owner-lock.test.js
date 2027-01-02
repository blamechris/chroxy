import { it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { acquireStateOwner, StateLockRefusal } from '../src/state-owner.js'
import { SessionStatePersistence } from '../src/session-state-persistence.js'

const script = fileURLToPath(new URL('../src/state-keeper.js', import.meta.url))
const quiet = { warn() {}, error() {} }
const deadline = async (promise, ms = 10000) => {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Test deadline exceeded')), ms) })]) } finally { clearTimeout(timer) }
}
function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'keeper-lock-'))
  const owners = [], cleanups = []
  t.after(async () => { for (const action of cleanups.reverse()) await action(); for (const owner of owners) await owner.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return { dir, cleanup: action => cleanups.push(action), own: async opts => { const owner = await deadline(acquireStateOwner({ dir, _nodeArgs: [], log: quiet, ...opts })); owners.push(owner); return owner } }
}
function lockAttempt(dir) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, '--own', '--dir', dir, '--parent', String(process.pid), '--mode', 'once'], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' })
  return deadline(new Promise((resolve, reject) => {
    let message
    child.on('message', value => { message = value; if (value.op === 'held') child.disconnect() })
    child.on('error', reject)
    child.on('exit', code => resolve({ code, message }))
  }), 9000).finally(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
}

it('real writes publish in order and supersede stale sequences without altering the family', async t => {
  const { dir, own } = setup(t)
  const owner = await own()
  assert.equal(owner.writer.synchronous, undefined)
  assert.deepEqual(Object.keys(owner.status()), ['held', 'supported', 'reason', 'keeperPid', 'lost', 'restoredFrom'])
  const first = await owner.writer({ seq: 1, bytes: '1', durable: true })
  const results = [first, ...await Promise.all([2, 1, 3].map(seq => owner.writer({ seq, bytes: Buffer.from(String(seq)), durable: true }))) ]
  assert.deepEqual(results.map(a => a.result), ['published', 'published', 'superseded', 'published'])
  assert.equal(fs.readFileSync(join(dir, 'session-state.json'), 'utf8'), '3')
  assert.equal(fs.readFileSync(join(dir, 'session-state.json.bak'), 'utf8'), '2')
  assert.equal(fs.statSync(join(dir, 'session-state.lock')).size, 0)
  if (process.platform !== 'win32') assert.equal(fs.statSync(join(dir, 'session-state.json')).mode & 0o777, 0o600)
})

it('a reachable SQLite handle survives forced GC between writes and excludes a real contender', async t => {
  const { own, dir } = setup(t)
  const owner = await own({
    _testKeeperArgs: ['--test-force-gc', '1'],
    _spawn: (exe, args, opts) => spawn(exe, ['--expose-gc', ...args], opts),
  })
  await owner.writer({ seq: 1, bytes: '{}', durable: false })
  const contender = await lockAttempt(dir)
  assert.equal(contender.message?.kind, 'contended')
  assert.equal(contender.code, 75)
  assert.equal((await owner.writer({ seq: 2, bytes: '{"next":1}', durable: true })).result, 'published')
})

it('read-only empty lock files refuse false ownership through the second-connection check', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const { own, dir } = setup(t)
  const path = join(dir, 'session-state.lock')
  fs.writeFileSync(path, '', { mode: 0o400 })
  await assert.rejects(own(), error => error instanceof StateLockRefusal && error.kind === 'error' && /Second connection/.test(error.detail))
})

for (const kind of ['nonempty', 'directory', 'symlink']) it(`rejects a ${kind} lock path before opening SQLite`, { skip: kind === 'symlink' && process.platform === 'win32' }, async t => {
  const { own, dir } = setup(t)
  const path = join(dir, 'session-state.lock')
  if (kind === 'nonempty') fs.writeFileSync(path, 'not sqlite')
  if (kind === 'directory') fs.mkdirSync(path)
  if (kind === 'symlink') { fs.writeFileSync(join(dir, 'target'), ''); fs.symlinkSync(join(dir, 'target'), path) }
  await assert.rejects(own(), error => error.kind === 'error' && /regular empty/.test(error.detail))
})

it('creates a missing data folder privately without changing an existing folder mode', async t => {
  const { own, dir } = setup(t)
  const missing = join(dir, 'missing')
  const owner = await own({ dir: missing })
  assert.equal(owner.status().held, true)
  if (process.platform !== 'win32') assert.equal(fs.statSync(missing).mode & 0o777, 0o700)
  const existing = join(dir, 'existing')
  fs.mkdirSync(existing, { mode: 0o750 })
  await own({ dir: existing })
  if (process.platform !== 'win32') assert.equal(fs.statSync(existing).mode & 0o777, 0o750)
})

it('two simultaneous first starts race a missing folder and one refuses only as contended', async t => {
  const { dir, own } = setup(t)
  const results = await Promise.allSettled([own({ dir: join(dir, 'new') }), own({ dir: join(dir, 'new') })])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(results.find(r => r.status === 'rejected').reason.kind, 'contended')
})

it('inherited preloads never execute in the keeper', async t => {
  const { dir, own } = setup(t)
  const preload = join(dir, 'preload.cjs'), marker = join(dir, 'ran')
  fs.writeFileSync(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`)
  const saved = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = `--require "${preload.replaceAll('\\', '\\\\')}" --max-old-space-size=512`
  try { await own({ _nodeArgs: ['-r', preload] }) } finally {
    if (saved === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = saved
  }
  assert.equal(fs.existsSync(marker), false)
})

it('a server read and a foreign process open/close cannot drop the keeper lock', async t => {
  const { own, dir } = setup(t)
  await own()
  const path = join(dir, 'session-state.lock')
  fs.readFileSync(path)
  // The child's argv[1] is the file to open, not a script path.
  // lint-ignore-entry-point-guard
  const reader = spawnSync(process.execPath, ['-e', `const fs=require('node:fs');fs.closeSync(fs.openSync(process.argv[1],'r'))`, path], { timeout: 3000 })
  assert.equal(reader.status, 0)
  const result = await lockAttempt(dir)
  assert.equal(result.message?.kind, 'contended')
})

for (const action of ['delete', 'replace']) it(`detects ${action} of the lock before the next write and publishes nothing`, { skip: process.platform === 'win32' }, async t => {
  const { own, dir } = setup(t)
  const owner = await own()
  await owner.writer({ seq: 1, bytes: 'old', durable: true })
  let losses = 0
  const loss = new Promise(resolve => owner.onLost(() => { losses++; assert.equal(owner.status().lost, true); resolve() }))
  const lock = join(dir, 'session-state.lock')
  if (action === 'delete') fs.unlinkSync(lock)
  else { fs.writeFileSync(join(dir, 'replacement'), ''); fs.renameSync(join(dir, 'replacement'), lock) }
  const ack = await deadline(owner.writer({ seq: 2, bytes: 'new', durable: true }))
  assert.equal(ack.error, 'owner-lost')
  await deadline(loss)
  assert.equal(losses, 1)
  assert.equal(fs.readFileSync(join(dir, 'session-state.json'), 'utf8'), 'old')
  assert.equal(fs.existsSync(join(dir, 'session-state.json.bak')), false)
})

it('sweeps only dead-pid state temps and ignores crash journals', async t => {
  const { own, dir } = setup(t)
  const dead = spawnSync(process.execPath, ['-e', ''], { timeout: 3000 }).pid
  const stale = `session-state.json.tmp-${dead}`, staleAsync = stale + '-async', live = `session-state.json.tmp-${process.pid}`
  for (const name of [stale, staleAsync, live, 'session-state.json.tmp-no-pid', 'session-state.lock-journal']) fs.writeFileSync(join(dir, name), 'leftover')
  await own()
  assert.equal(fs.existsSync(join(dir, stale)), false)
  assert.equal(fs.existsSync(join(dir, staleAsync)), false)
  for (const name of [live, 'session-state.json.tmp-no-pid']) assert.equal(fs.existsSync(join(dir, name)), true)
})

it('reports unavailable SQLite as unsupported', async t => {
  const { own } = setup(t)
  await assert.rejects(own({
    _spawn: (exe, args, opts) => spawn(exe, ['--no-experimental-sqlite', ...args], opts),
  }), error => error.kind === 'unsupported' && error.exitCode === 78)
})

it('discards only the corrupt main identity read from the same descriptor', async t => {
  const { own, dir } = setup(t)
  const owner = await own(), path = join(dir, 'session-state.json')
  fs.writeFileSync(path, 'corrupt')
  const fd = fs.openSync(path, 'r'), identity = fs.fstatSync(fd, { bigint: true })
  fs.closeSync(fd)
  fs.writeFileSync(join(dir, 'replaced'), 'replacement'); fs.renameSync(join(dir, 'replaced'), path)
  assert.equal((await owner.discardCorruptMain(identity)).result, 'superseded')
  assert.equal(fs.readFileSync(path, 'utf8'), 'replacement')
  assert.equal((await owner.discardCorruptMain(fs.statSync(path, { bigint: true }))).result, 'published')
  assert.equal(fs.existsSync(path), false)
})

it('30 MB state: twenty durable writes report p95, blocked time and both processes memory', { timeout: 180000 }, async t => {
  const { own, dir } = setup(t)
  let keeperMemory, maxKeeperRss = 0, maxParentRss = 0
  const acquisitionStart = performance.now()
  const owner = await own({ _testKeeperArgs: ['--test-metrics', '1'] })
  const acquisitionMs = performance.now() - acquisitionStart
  const writer = request => owner.writer(request).then(ack => {
    keeperMemory = ack.memory
    maxKeeperRss = Math.max(maxKeeperRss, keeperMemory.rss)
    maxParentRss = Math.max(maxParentRss, process.memoryUsage().rss)
    return ack
  })
  const persistence = new SessionStatePersistence({ stateFilePath: join(dir, 'session-state.json'), writer })
  const text = 'x'.repeat(30 * 1024 * 1024), elapsed = [], blocked = []
  let worstHeartbeat = 0, lastBeat = performance.now()
  const beat = setInterval(() => { const now = performance.now(); worstHeartbeat = Math.max(worstHeartbeat, now - lastBeat); lastBeat = now }, 5)
  try {
    for (let i = 0; i < 20; i++) {
      const start = performance.now()
      const snapshot = persistence.serializeState({ sessions: [{ text, i }] }, { durable: true })
      blocked.push(performance.now() - start)
      assert.equal((await deadline(snapshot.done, 130000)).result, 'published')
      elapsed.push(performance.now() - start)
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  } finally { clearInterval(beat) }
  elapsed.sort((a, b) => a - b)
  const p95 = elapsed[Math.ceil(elapsed.length * 0.95) - 1]
  t.diagnostic(JSON.stringify({ node: process.version, bytes: Buffer.byteLength(text), writes: 20, acquisitionMs, p95Ms: p95, maxParentRss, maxKeeperRss, maxCallerBlockedMs: Math.max(...blocked), worstHeartbeatMs: worstHeartbeat, parentMemory: process.memoryUsage(), keeperMemory }))
  assert.ok(p95 < 1500, `durable state writes p95 ${p95.toFixed(1)}ms exceeded 1500ms`)
})


it('a pending request alone keeps a minimal parent alive until its acknowledgement', async t => {
  const { dir, cleanup } = setup(t)
  const gate = join(dir, 'minimal-gate'), parentScript = join(dir, 'parent.mjs'), marker = join(dir, 'ack')
  const module = new URL('../src/state-owner.js', import.meta.url).href
  fs.writeFileSync(parentScript, `import {writeFileSync} from 'node:fs';import {acquireStateOwner} from ${JSON.stringify(module)};const owner=await acquireStateOwner({dir:${JSON.stringify(dir)},_nodeArgs:[],_testKeeperArgs:['--test-pause-before-publish',${JSON.stringify(gate)}]});const ack=await owner.writer({seq:1,durable:true,bytes:'final'});writeFileSync(${JSON.stringify(marker)},ack.result);await owner.close()`)
  const parent = spawn(process.execPath, [parentScript], { stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  parent.stderr.on('data', data => { stderr += data })
  let exit
  const ended = new Promise(resolve => parent.on('exit', (code, signal) => { exit = { code, signal }; resolve() }))
  cleanup(async () => { fs.writeFileSync(gate, ''); if (!exit) parent.kill('SIGKILL'); await deadline(ended) })
  const started = performance.now()
  await deadline(new Promise((resolve, reject) => {
    const check = () => {
      if (exit) return reject(new Error(`Minimal parent exited before acknowledgement: ${JSON.stringify(exit)} ${stderr}`))
      if (fs.existsSync(gate + '.ready')) return resolve()
      if (performance.now() - started > 5000) return reject(new Error('Minimal parent failed to send write'))
      setTimeout(check, 10)
    }
    check()
  }))
  assert.equal(exit, undefined, 'minimal parent must remain alive while its only request is pending')
  fs.writeFileSync(gate, '')
  await deadline(ended)
  assert.equal(exit.code, 0, stderr)
  assert.equal(fs.readFileSync(marker, 'utf8'), 'published')
})

it('checks ownership again after the temp is written and before publication', { skip: process.platform === 'win32' }, async t => {
  const { dir, own } = setup(t)
  const gate = join(dir, 'identity-gate')
  const owner = await own({ _testKeeperArgs: ['--test-pause-before-publish', gate] })
  const writing = owner.writer({ seq: 1, bytes: 'old owner', durable: true })
  const started = performance.now()
  await deadline(new Promise((resolve, reject) => {
    const check = () => {
      if (fs.existsSync(gate + '.ready')) return resolve()
      if (performance.now() - started > 5000) return reject(new Error('Temp file gate not reached'))
      setTimeout(check, 10)
    }
    check()
  }))
  const lock = join(dir, 'session-state.lock')
  fs.writeFileSync(join(dir, 'new-lock'), ''); fs.renameSync(join(dir, 'new-lock'), lock)
  const replacement = await own()
  assert.equal((await replacement.writer({ seq: 1, bytes: 'replacement', durable: true })).result, 'published')
  const before = fs.readdirSync(dir).filter(name => name.startsWith('session-state.json')).map(name => [name, fs.readFileSync(join(dir, name), 'utf8')])
  fs.writeFileSync(gate, '')
  assert.equal((await deadline(writing)).error, 'owner-lost')
  const after = before.map(([name]) => [name, fs.readFileSync(join(dir, name), 'utf8')])
  assert.deepEqual(after, before, 'loss after staging must leave the replacement family untouched')
})

it('detects a replaced lock on its real sixty-second idle identity check without another write', { skip: process.platform === 'win32', timeout: 70000 }, async t => {
  const { dir, own } = setup(t)
  const owner = await own()
  const loss = new Promise(resolve => owner.onLost(resolve))
  fs.writeFileSync(join(dir, 'new-lock'), ''); fs.renameSync(join(dir, 'new-lock'), join(dir, 'session-state.lock'))
  let timer
  const noticed = await Promise.race([loss.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), 65000) })])
  clearTimeout(timer)
  assert.equal(noticed, true, 'idle identity check must report loss within one check interval')
  assert.equal(owner.status().lost, true)
  assert.equal(owner.status().held, false)
  assert.equal(fs.existsSync(join(dir, 'session-state.json')), false)
})

it('Windows refuses deletion and replacement of an actively held lock', { skip: process.platform !== 'win32' }, async t => {
  const { dir, own } = setup(t)
  const owner = await own(), lock = join(dir, 'session-state.lock')
  assert.throws(() => fs.unlinkSync(lock))
  fs.writeFileSync(join(dir, 'replacement'), '')
  assert.throws(() => fs.renameSync(join(dir, 'replacement'), lock))
  assert.equal((await owner.writer({ seq: 1, bytes: 'held', durable: true })).result, 'published')
})


it('refuses a lock file replaced between SQLite acquisition and the identity comparison', { skip: process.platform === 'win32' }, async t => {
  const { dir, own } = setup(t), gate = join(dir, 'acquisition-identity')
  const acquiring = own({ _testKeeperArgs: ['--test-pause-before-held', gate] })
  const started = performance.now()
  await deadline(new Promise((resolve, reject) => {
    const check = () => {
      if (fs.existsSync(gate + '.ready')) return resolve()
      if (performance.now() - started > 5000) return reject(new Error('Acquisition identity gate not reached'))
      setTimeout(check, 10)
    }
    check()
  }))
  fs.writeFileSync(join(dir, 'replacement'), '')
  fs.renameSync(join(dir, 'replacement'), join(dir, 'session-state.lock'))
  const refused = assert.rejects(acquiring, error => error.kind === 'error' && /changed during acquisition/.test(error.detail))
  fs.writeFileSync(gate, '')
  await refused
})
