import { it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireStateOwner } from '../src/state-owner.js'
import { SessionStatePersistence } from '../src/session-state-persistence.js'

const injection = new URL('./fixtures/state-keeper-inject.mjs', import.meta.url).href
const until = async (predicate, label, timeout = 5000) => {
  const end = performance.now() + timeout
  while (!predicate()) {
    assert.ok(performance.now() < end, `Deadline waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'keeper-corrections-'))
  const owners = []
  const warnings = []
  const faults = value => fs.writeFileSync(join(dir, 'faults.json'), JSON.stringify(value))
  faults({})
  t.after(async () => {
    for (const owner of owners.reverse()) await owner.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const own = async (options = {}, inject = {}) => {
    const owner = await acquireStateOwner({
      dir, _nodeArgs: [], log: { warn: line => warnings.push(line), error() {} },
      _spawn: (exe, args, opts) => spawn(exe, ['--import', injection, ...args], {
        ...opts, env: { ...opts.env, CHROXY_KEEPER_TEST: JSON.stringify({ dir, ...inject }) },
      }), ...options,
    })
    owners.push(owner)
    return owner
  }
  return { dir, own, faults, warnings }
}

it('keeper strips watch, test, inspector and env-file switches in real processes', { timeout: 20000 }, async t => {
  const { dir, own } = setup(t)
  const envFile = join(dir, 'preload.env')
  const preload = join(dir, 'preload.cjs')
  const marker = join(dir, 'preload-ran')
  fs.writeFileSync(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`)
  fs.writeFileSync(envFile, `NODE_OPTIONS=--require ${preload}\n`)
  const cases = [
    ['--watch', '--watch-path', dir, '--watch-preserve-output', '--watch-kill-signal', 'SIGINT'],
    [`--watch-path=${dir}`, '--watch-preserve-output', '--watch-kill-signal=SIGTERM'],
    ['--test', '--test-name-pattern', 'no-such-test', '--test-reporter=spec', '--inspect-brk=0', '--inspect-port', '0', '--inspect-publish-uid', 'stderr,http'],
    ['--env-file', envFile, '--env-file-if-exists', 'missing.env'],
    [`--env-file=${envFile}`, '--env-file-if-exists=missing.env'],
    ['-pe', 'process.exit(99)'],
    ['--require', join(dir, 'missing.cjs')],
    ['--experimental-config-file', join(dir, 'config.json')],
    [`--experimental-config-file=${join(dir, 'config.json')}`, '--experimental-default-config-file'],
    ['--test-rerun-failures', join(dir, 'results.json'), '--test-new-operand', 'unused'],
  ]
  for (const args of cases) {
    const owner = await own({ _nodeArgs: args })
    const ack = await owner.writer({ seq: 1, bytes: '{}', durable: true })
    assert.equal(ack.result, 'published', JSON.stringify(args))
    await owner.close()
    assert.equal(fs.existsSync(marker), false, 'env-file preload must never run')
  }
})

it('keeper drops quoted and escaped NODE_OPTIONS tokens in real processes', async t => {
  const { dir, own } = setup(t)
  const preload = join(dir, 'preload.cjs'), marker = join(dir, 'preload-ran')
  fs.writeFileSync(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`)
  const saved = process.env.NODE_OPTIONS
  try {
    for (const options of [
      String.raw`--max-old-space-size=512\ --no-warnings`,
      `--experimental-config-file=${join(dir, 'missing.json')} --experimental-default-config-file`,
      `--require "${preload.replaceAll('\\', '\\\\')}" "--no-warnings" --max_old_space_size=512`,
      '--test-rerun-failures results.json --test-new-operand unused',
    ]) {
      process.env.NODE_OPTIONS = options
      const owner = await own()
      assert.equal((await owner.writer({ seq: 1, bytes: '{}' })).result, 'published')
      await owner.close()
    }
  } finally {
    if (saved === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = saved
  }
  assert.equal(fs.existsSync(marker), false)
})

it('a waiter gets the full folder check after contention lasts more than five seconds', { timeout: 14000 }, async t => {
  const { own } = setup(t)
  const first = await own({}, { classifyDelay: 100 })
  const baseline = first.status()
  assert.notEqual(baseline.reason, 'Filesystem classification timed out')
  let waiting
  const acquiring = own({ mode: 'wait', onWaiting: value => { waiting = value } }, { classifyDelay: 100 })
  await until(() => waiting, 'five-second waiting notice', 7000)
  await first.close()
  const status = (await acquiring).status()
  assert.equal(status.supported, baseline.supported)
  assert.equal(status.reason, baseline.reason)
})

it('a waiter that gets the folder just before the waiting notice still checks it in full', { timeout: 14000 }, async t => {
  const { own } = setup(t)
  const first = await own({}, { classifyDelay: 100 })
  const baseline = first.status()
  const acquiring = own({ mode: 'wait' }, { classifyDelay: 100 })
  await new Promise(resolve => setTimeout(resolve, 4500))
  await first.close()
  const status = (await acquiring).status()
  assert.equal(status.supported, baseline.supported)
  assert.equal(status.reason, baseline.reason)
})

it('a contended keeper repeats waiting about every thirty seconds', { timeout: 10000 }, async t => {
  const { own } = setup(t)
  const first = await own()
  const pulses = []
  const acquiring = own({ mode: 'wait', onWaiting: value => pulses.push(value) }, { fastWait: true })
  try {
    await until(() => pulses.length >= 3, 'repeated waiting pulses')
    assert.ok(pulses.every(value => value.kind === 'contended'))
  } finally {
    await first.close()
    assert.equal((await acquiring).status().held, true)
  }
})

for (const code of ['ENOENT', 'EPERM', 'EBUSY', 'EACCES']) {
  it(`stale temp ${code} is best effort and reports only non-ENOENT failures`, async t => {
    const { dir, own, faults, warnings } = setup(t)
    const stale = join(dir, 'session-state.json.tmp-99999999')
    fs.writeFileSync(stale, 'stale')
    faults({ sweep: code })
    const owner = await own()
    assert.equal(owner.status().held, true)
    if (code === 'ENOENT') assert.equal(warnings.length, 0)
    else await until(() => warnings.some(line => line.includes(`(${code})`)), 'sweep warning')
  })
}

it('a stale temp directory cannot prevent acquisition', async t => {
  const { dir, own, warnings } = setup(t)
  fs.mkdirSync(join(dir, 'session-state.json.tmp-99999999'))
  assert.equal((await own()).status().held, true)
  await until(() => warnings.length > 0, 'directory sweep warning')
})

it('a corrupt main stays barred through deletion and publication failures until a good publish', async t => {
  const { dir, own, faults } = setup(t)
  const main = join(dir, 'session-state.json'), bak = main + '.bak'
  fs.writeFileSync(main, 'corrupt')
  fs.writeFileSync(bak, 'good backup')
  const owner = await own()
  faults({ discard: 'EPERM', publish: 'ENOSPC' })
  assert.equal((await owner.discardCorruptMain(fs.statSync(main, { bigint: true }))).error, 'EPERM')
  for (const seq of [1, 2]) {
    const ack = await owner.writer({ seq, durable: true, bytes: 'failed publication' })
    assert.equal(ack.result, 'failed')
    assert.equal(ack.error, 'ENOSPC')
    assert.equal(fs.readFileSync(bak, 'utf8'), 'good backup')
    assert.equal(fs.readFileSync(main, 'utf8'), 'corrupt')
  }
  faults({})
  assert.equal((await owner.writer({ seq: 3, bytes: 'good main', durable: true })).result, 'published')
  assert.equal(fs.readFileSync(bak, 'utf8'), 'good backup')
  faults({ publish: 'EACCES' })
  assert.equal((await owner.writer({ seq: 4, bytes: 'failed later write', durable: true })).error, 'EACCES')
  assert.equal(fs.readFileSync(bak, 'utf8'), 'good main', 'only a successfully published main may replace the backup')
})

it('write failures send safe codes without messages or paths', async t => {
  const { own, faults } = setup(t)
  const owner = await own()
  for (const [i, code] of ['ENOSPC', 'EACCES', 'private/path', 'bad code', ''].entries()) {
    faults({ publish: code || 'private message' })
    const ack = await owner.writer({ seq: i + 1, bytes: 'private payload', durable: true })
    assert.equal(ack.result, 'failed')
    assert.equal(ack.error, /^[A-Z][A-Z0-9_]*$/.test(code) ? code : 'state-operation-failed')
    assert.equal(JSON.stringify(ack).includes('private'), false)
  }
})

for (const mode of ['once', 'wait']) {
  it(`a delayed keeper on a held folder answers ${mode} as contended`, { timeout: 14000 }, async t => {
    const { own } = setup(t)
    const first = await own()
    let waiting
    const acquiring = own({ mode, onWaiting: value => { waiting = value } }, { delay: 2300 })
    if (mode === 'once') await assert.rejects(acquiring, error => error.kind === 'contended' && error.exitCode === 75)
    else {
      await until(() => waiting, 'delayed contention notice', 6500)
      assert.equal(waiting.kind, 'contended')
      await first.close()
      assert.equal((await acquiring).status().held, true)
    }
  })
}

it('a late acquisition including folder classification finishes before the owner deadline', { timeout: 12000 }, async t => {
  const { dir, own } = setup(t)
  const gate = join(dir, 'late-held')
  const acquiring = own({ _testKeeperArgs: ['--test-pause-before-held', gate] }, { delay: 2300, classifyDelay: 1800 })
  await until(() => fs.existsSync(gate + '.ready'), 'late acquisition gate')
  const start = performance.now()
  await until(() => performance.now() - start >= 3500, 'late acquisition release')
  fs.writeFileSync(gate, '')
  const owner = await acquiring
  assert.equal(owner.status().held, true)
  assert.equal((await owner.writer({ seq: 1, bytes: 'late success' })).result, 'published')
})


it('an immutable stale temp cannot prevent acquisition', { skip: process.platform !== 'darwin' }, async t => {
  const { dir, own, warnings } = setup(t)
  const stale = join(dir, 'session-state.json.tmp-99999999')
  fs.writeFileSync(stale, 'stale')
  assert.equal(spawnSync('/usr/bin/chflags', ['uchg', stale]).status, 0)
  try {
    assert.equal((await own()).status().held, true)
    await until(() => warnings.some(line => line.includes('(EPERM)')), 'immutable temp warning')
  } finally {
    assert.equal(spawnSync('/usr/bin/chflags', ['nouchg', stale]).status, 0)
  }
})

it('persistence logs the keeper write failure code', async t => {
  const { dir, own, faults } = setup(t)
  const owner = await own()
  const errors = []
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')))
  faults({ publish: 'ENOSPC' })
  const persistence = new SessionStatePersistence({ stateFilePath: join(dir, 'session-state.json'), writer: owner.writer })
  const snapshot = persistence.serializeState({ sessions: [] }, { durable: true })
  assert.equal((await snapshot.done).result, 'failed')
  assert.ok(errors.some(line => line.includes('Failed to persist session state: ENOSPC')))
  assert.equal(errors.some(line => line.includes('private path and session payload')), false)
})


it('a preload in the parent execArgv cannot prevent the keeper from starting', async t => {
  const { dir, own } = setup(t)
  const original = process.execArgv
  process.execArgv = ['--require', join(dir, 'missing-parent-preload.cjs')]
  try {
    assert.equal((await own({ _nodeArgs: undefined })).status().held, true)
  } finally {
    process.execArgv = original
  }
})
