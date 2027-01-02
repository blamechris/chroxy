import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acquireStateOwner } from '../src/state-owner.js'

const fixture = fileURLToPath(new URL('./fixtures/state-owner-parent.mjs', import.meta.url))
const keeper = fileURLToPath(new URL('../src/state-keeper.js', import.meta.url))
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' } }
const until = (predicate, label, timeout = 5000) => new Promise((resolve, reject) => {
  const deadline = performance.now() + timeout
  const check = () => {
    try { if (predicate()) { resolve(); return } } catch (error) { reject(error); return }
    if (performance.now() >= deadline) { reject(new Error(`Deadline waiting for ${label}`)); return }
    setTimeout(check, 15)
  }
  check()
})
function launch(dir, options = {}, launchOptions = {}) {
  const child = spawn(process.execPath, [fixture, dir, JSON.stringify(options)], {
    stdio: ['ignore', 'pipe', 'ignore', 'ipc'], serialization: 'advanced', windowsHide: true, ...launchOptions,
  })
  const messages = []
  const keeperPids = []
  const pending = new Set()
  let exit
  child.on('message', message => {
    messages.push(message)
    if (message.op === 'keeper') keeperPids.push(message.keeperPid)
    for (const wake of pending) wake()
  })
  child.on('exit', (code, signal) => { exit = { code, signal }; for (const wake of pending) wake() })
  const wait = (op, timeout = 7000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(check); reject(new Error(`Deadline waiting for fixture ${op}`)) }, timeout)
    const check = () => {
      const index = messages.findIndex(message => message.op === op)
      if (index >= 0) { clearTimeout(timer); pending.delete(check); resolve(messages.splice(index, 1)[0]) }
      else if (exit) { clearTimeout(timer); pending.delete(check); reject(new Error(`Fixture exited ${JSON.stringify(exit)} before ${op}`)) }
    }
    pending.add(check)
    check()
  })
  return { child, wait, keeperPids, options, send: message => child.send(message), exited: () => exit }
}
const cleanups = new WeakMap()
const cleanup = (t, fn) => cleanups.get(t).push(fn)
const folder = t => {
  const dir = mkdtempSync(join(tmpdir(), 'state-owner-lifecycle-'))
  cleanups.set(t, [])
  t.after(async () => {
    try {
      for (const action of cleanups.get(t).reverse()) await action()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  return dir
}
const main = dir => join(dir, 'session-state.json')
const publish = async (owner, text, seq = 1) => {
  const ack = await owner.writer({ seq, durable: true, bytes: Buffer.from(text) })
  assert.equal(ack.result, 'published')
}
const acquire = dir => acquireStateOwner({ dir, _nodeArgs: [] })
const cleanupParent = (t, parent) => cleanup(t, async () => {
  if (!parent.exited()) {
    parent.child.kill('SIGKILL')
    await until(() => parent.exited(), 'fixture cleanup exit')
  }
  const args = parent.options.keeperArgs || []
  for (let i = 0; i < args.length; i += 2) {
    if (args[i].startsWith('--test-pause-')) writeFileSync(args[i + 1], '')
  }
  for (const pid of parent.keeperPids) {
    try { await until(() => !alive(pid), 'fixture keeper cleanup exit') } catch (error) {
      if (alive(pid)) process.kill(pid, 'SIGKILL')
      await until(() => !alive(pid), 'fixture keeper forced cleanup exit')
      throw error
    }
  }
})
const stopParent = async parent => {
  parent.send({ op: 'close' })
  await parent.wait('closed')
  await until(() => parent.exited(), 'fixture close')
}
const snapshotFamily = dir => Object.fromEntries(readdirSync(dir).filter(name => /^session-state\.json(?:$|\.)/.test(name)).sort().map(name => [name, readFileSync(join(dir, name), 'utf8')]))

describe('state owner real-process lifecycle', () => {
  for (const mode of ['once', 'wait']) for (const busy of [false, true]) {
    it(`a parent blocked for 7.5 seconds reads the ${busy ? 'contended' : 'held'} answer in ${mode} mode`, { timeout: 20000 }, async t => {
      const dir = folder(t)
      const first = busy ? await acquire(dir) : null
      if (first) cleanup(t, () => first.close())
      const parent = launch(dir, { mode, blockAfterSpawn: 7500 })
      cleanupParent(t, parent)
      await parent.wait('keeper')
      if (busy && mode === 'once') {
        assert.equal((await parent.wait('refused', 12000)).kind, 'contended')
        await until(() => parent.exited(), 'contended parent exit')
        assert.equal(parent.exited().code, 75)
      } else {
        if (busy) {
          assert.equal((await parent.wait('waiting', 12000)).kind, 'contended')
          await first.close()
        }
        assert.equal((await parent.wait('held', 12000)).held, true)
        await stopParent(parent)
      }
    })
  }

  it('killing a keeper paused before publish loses the owner and cannot overwrite a takeover', { timeout: 15000 }, async t => {
    const dir = folder(t)
    const gate = join(dir, 'publish-gate')
    const parent = launch(dir, { keeperArgs: ['--test-pause-before-publish', gate], exitOnLost: true })
    cleanupParent(t, parent)
    await parent.wait('held')
    parent.send({ op: 'write', seq: 1, text: 'A' })
    await until(() => existsSync(gate + '.ready'), 'temp publication gate')
    assert.ok(readdirSync(dir).some(name => name.startsWith('session-state.json.tmp-')), 'pause must occur with a temp file on disk')
    parent.send({ op: 'killKeeper' })
    const ack = await parent.wait('ack')
    assert.equal(ack.result, 'failed')
    assert.equal(ack.error, 'owner-lost')
    await until(() => parent.exited(), 'simulated server loss exit')
    assert.equal(parent.exited().code, 70)
    const next = await acquire(dir)
    cleanup(t, () => next.close())
    await publish(next, 'X')
    const expected = snapshotFamily(dir)
    writeFileSync(gate, '')
    await next.close()
    const observationStarted = performance.now()
    await until(() => {
      assert.deepEqual(snapshotFamily(dir), expected, 'old keeper must never alter the replacement family')
      return performance.now() - observationStarted >= 200
    }, 'replacement family remains stable')
  })

  it('a built snapshot cannot be sent after its keeper dies', { timeout: 10000 }, async t => {
    const dir = folder(t)
    const parent = launch(dir)
    cleanupParent(t, parent)
    await parent.wait('held')
    parent.send({ op: 'snapshot', text: 'stale snapshot' })
    await parent.wait('snapshot')
    parent.send({ op: 'killKeeper' })
    await parent.wait('lost')
    const next = await acquire(dir)
    cleanup(t, () => next.close())
    await publish(next, 'replacement')
    parent.send({ op: 'sendSnapshot', seq: 1 })
    const ack = await parent.wait('ack')
    assert.equal(ack.result, 'failed')
    assert.equal(ack.error, 'owner-lost')
    assert.equal(readFileSync(main(dir), 'utf8'), 'replacement')
    await stopParent(parent)
  })

  it('a kill between rotation and publish leaves the backup usable through the next write', { timeout: 10000 }, async t => {
    const dir = folder(t)
    writeFileSync(main(dir), 'recoverable')
    const gate = join(dir, 'rotate-gate')
    const parent = launch(dir, { keeperArgs: ['--test-pause-after-rotate', gate] })
    cleanupParent(t, parent)
    await parent.wait('held')
    parent.send({ op: 'write', seq: 1, text: 'interrupted' })
    await until(() => existsSync(gate + '.ready'), 'post-rotation gate')
    parent.send({ op: 'killKeeper' })
    await parent.wait('lost')
    assert.ok(existsSync(main(dir) + '.bak'), 'rotation must preserve main as a backup before publication')
    assert.equal(readFileSync(main(dir) + '.bak', 'utf8'), 'recoverable')
    const next = await acquire(dir)
    cleanup(t, () => next.close())
    // B2a has no restore wiring: the caller reads the surviving backup.
    const restored = readFileSync(main(dir) + '.bak', 'utf8')
    await publish(next, restored)
    assert.equal(readFileSync(main(dir), 'utf8'), 'recoverable')
    assert.equal(readFileSync(main(dir) + '.bak', 'utf8'), 'recoverable')
    await stopParent(parent)
  })

  it('a fully received write completes after the server is killed and releases the lock', { timeout: 12000 }, async t => {
    const dir = folder(t)
    const gate = join(dir, 'parent-death-gate')
    const parent = launch(dir, { keeperArgs: ['--test-pause-before-publish', gate] })
    cleanupParent(t, parent)
    const { keeperPid } = await parent.wait('held')
    const bytes = 'complete snapshot'.repeat(10000)
    parent.send({ op: 'write', seq: 1, text: bytes })
    await until(() => existsSync(gate + '.ready'), 'write received by keeper')
    parent.child.kill('SIGKILL')
    await until(() => parent.exited(), 'server death')
    writeFileSync(gate, '')
    const started = performance.now()
    const next = await acquire(dir)
    cleanup(t, () => next.close())
    const takeoverMs = performance.now() - started
    assert.ok(takeoverMs < 5000, 'takeover must acquire in under five seconds')
    t.diagnostic(`Takeover after parent kill: ${takeoverMs.toFixed(1)}ms`)
    if (existsSync(main(dir))) assert.equal(readFileSync(main(dir), 'utf8'), bytes)
    await until(() => !alive(keeperPid), 'old keeper exit')
  })

  for (const route of ['both', 'timer', 'disconnect']) {
    it(`queued writes drain after parent death through ${route}`, { timeout: 14000 }, async t => {
      const dir = folder(t)
      const gate = join(dir, 'queued-parent-death')
      const parent = launch(dir, { keeperArgs: ['--test-pause-before-publish', gate], inject: { route } })
      cleanupParent(t, parent)
      const { keeperPid } = await parent.wait('held')
      parent.send({ op: 'write', seq: 1, text: 'first' })
      await until(() => existsSync(gate + '.ready'), 'first write busy')
      assert.equal((await parent.wait('sent')).seq, 1)
      parent.send({ op: 'write', seq: 2, text: 'queued second write' })
      assert.equal((await parent.wait('sent')).seq, 2, 'second request must reach the keeper pipe')
      parent.child.kill('SIGKILL')
      await until(() => parent.exited(), 'queued write server death')
      const busy = performance.now()
      await until(() => performance.now() - busy >= 1500, 'keeper busy beyond parent timer')
      writeFileSync(gate, '')
      await until(() => !alive(keeperPid), `${route} parent loss releases keeper`)
      assert.equal(readFileSync(main(dir), 'utf8'), 'queued second write', 'fully received second request must be published')
      const next = await acquire(dir)
      await next.close()
    })
  }

  it('provider and real terminal children cannot retain the keeper lock after server death', { timeout: 20000 }, async t => {
    const dir = folder(t)
    const stop = join(dir, 'stop-children')
    const parent = launch(dir)
    cleanupParent(t, parent)
    await parent.wait('held')
    parent.send({ op: 'children', stop })
    const children = await parent.wait('children')
    cleanup(t, () => writeFileSync(stop, ''))
    assert.ok(alive(children.providerPid), 'provider child must be running')
    if (!children.ptyPid) t.diagnostic(`Real node-pty child unavailable: ${children.ptyError}`)
    else assert.ok(alive(children.ptyPid), 'terminal child must be running')
    parent.child.kill('SIGKILL')
    await until(() => parent.exited(), 'parent death with child processes')
    assert.ok(alive(children.providerPid), 'provider must outlive its parent for this guard')
    if (children.ptyPid) assert.ok(alive(children.ptyPid), 'terminal must outlive its parent for this guard')
    const next = await acquire(dir)
    cleanup(t, () => next.close())
    await publish(next, 'new owner')
    writeFileSync(stop, '')
    await until(() => !alive(children.providerPid), 'provider child exit')
    if (children.ptyPid) await until(() => !alive(children.ptyPid), 'terminal child exit')
    if (!children.ptyPid) t.skip(`provider case passed; native terminal unavailable: ${children.ptyError}`)
  })

  it('a server killed before held leaves no keeper holding the folder', { timeout: 10000 }, async t => {
    const dir = folder(t)
    const gate = join(dir, 'held-gate')
    const parent = launch(dir, { keeperArgs: ['--test-pause-before-held', gate] })
    cleanupParent(t, parent)
    await until(() => existsSync(gate + '.ready'), 'before-held gate')
    parent.child.kill('SIGKILL')
    await until(() => parent.exited(), 'pre-held parent exit')
    writeFileSync(gate, '')
    const next = await acquire(dir)
    cleanup(t, () => next.close())
    await publish(next, 'takeover')
  })

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGUSR2', 'SIGQUIT']) {
    it(`a process-group ${signal} does not interrupt the keeper's final write`, { skip: process.platform === 'win32', timeout: 10000 }, async t => {
      const dir = folder(t)
      const gate = join(dir, 'signal-gate')
      const parent = launch(dir, { keeperArgs: ['--test-pause-before-publish', gate] }, { detached: true })
      cleanupParent(t, parent)
      await parent.wait('held')
      parent.send({ op: 'write', seq: 1, text: 'final snapshot' })
      await until(() => existsSync(gate + '.ready'), 'signal publication gate')
      parent.send({ op: 'signalGroup', signal })
      await parent.wait('signal')
      writeFileSync(gate, '')
      assert.equal((await parent.wait('ack')).result, 'published')
      assert.equal(readFileSync(main(dir), 'utf8'), 'final snapshot')
      await stopParent(parent)
      const next = await acquire(dir)
      await next.close()
    })
  }

  it('wrong parent, absent IPC and immediately closed IPC leave no held keeper', { timeout: 10000 }, async t => {
    const dir = folder(t)
    for (const channel of ['wrong-parent', 'absent', 'closed']) {
      const connected = channel !== 'absent'
      const child = spawn(process.execPath, [keeper, '--own', '--dir', dir, '--parent', String(channel === 'wrong-parent' ? process.pid + 1000000 : process.pid), '--mode', 'once'], {
        stdio: ['ignore', 'ignore', 'ignore', ...(connected ? ['ipc'] : [])], windowsHide: true,
      })
      let held = false
      child.on('message', message => { if (message.op === 'held') held = true })
      if (channel === 'closed') child.disconnect()
      let exited = false
      child.on('exit', () => { exited = true })
      cleanup(t, async () => {
        if (!exited) child.kill('SIGKILL')
        await until(() => exited, 'invalid-parent keeper cleanup exit')
      })
      await until(() => held || exited, 'invalid-parent keeper ownership or exit')
      assert.equal(held, false, `${channel} must not report ownership`)
      await until(() => exited, 'invalid-parent keeper exit')
      if (channel !== 'closed') assert.equal(existsSync(join(dir, 'session-state.lock')), false, `${channel} must exit before creating a lock file`)
    }
    const next = await acquire(dir)
    await next.close()
  })

  it('a real waiter reports contention after five seconds and takes over', { timeout: 14000 }, async t => {
    const dir = folder(t)
    const first = await acquire(dir)
    cleanup(t, () => first.close())
    const started = performance.now()
    const waiter = launch(dir, { mode: 'wait' })
    cleanupParent(t, waiter)
    const waiting = await waiter.wait('waiting', 7500)
    assert.equal(waiting.kind, 'contended')
    assert.ok(performance.now() - started >= 4900, 'waiting notification must respect the five-second grace period')
    await first.close()
    await waiter.wait('held', 3000)
    waiter.send({ op: 'write', seq: 1, text: 'waiter won' })
    assert.equal((await waiter.wait('ack')).result, 'published')
    await stopParent(waiter)
  })
})
