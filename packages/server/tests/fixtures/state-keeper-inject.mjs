// Faults are injected only by tests after the client has built the keeper launch.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const options = JSON.parse(process.env.CHROXY_KEEPER_TEST || '{}')
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
if (options.delay) sleep(options.delay)
if (options.fastWait) {
  const now = performance.now.bind(performance)
  const timeout = globalThis.setTimeout
  let elapsed = 0
  performance.now = () => now() + elapsed
  globalThis.setTimeout = (fn, ms, ...args) => ms === 1000
    ? timeout(() => { elapsed += 1000; fn(...args) }, 10)
    : timeout(fn, ms, ...args)
}
if (options.route === 'timer') {
  const on = process.on.bind(process)
  process.on = (event, listener) => event === 'disconnect' ? process : on(event, listener)
}
if (options.route === 'disconnect') {
  const parent = process.ppid
  if (process.platform === 'win32') {
    const kill = process.kill.bind(process)
    process.kill = (pid, signal) => pid === parent && signal === 0 ? true : kill(pid, signal)
  } else Object.defineProperty(process, 'ppid', { get: () => parent })
}
if (options.classifyDelay) {
  for (const key of ['realpath', 'statfs']) {
    const original = fs.promises[key]
    fs.promises[key] = async (...args) => {
      await new Promise(resolve => setTimeout(resolve, options.classifyDelay))
      return original(...args)
    }
  }
}
if (options.dir) {
  const unlink = fs.unlinkSync
  const rename = fs.renameSync
  const control = () => JSON.parse(fs.readFileSync(join(options.dir, 'faults.json'), 'utf8'))
  const fail = code => { throw Object.assign(new Error('private path and session payload'), { code }) }
  fs.unlinkSync = path => {
    const faults = control()
    if (String(path) === join(options.dir, 'session-state.json') && faults.discard) fail(faults.discard)
    if (/session-state\.json\.tmp-99999999(?:-async)?$/.test(String(path)) && faults.sweep) fail(faults.sweep)
    return unlink(path)
  }
  fs.renameSync = (from, to) => {
    const faults = control()
    if (String(to) === join(options.dir, 'session-state.json') && faults.publish) fail(faults.publish)
    return rename(from, to)
  }
  syncBuiltinESMExports()
}
