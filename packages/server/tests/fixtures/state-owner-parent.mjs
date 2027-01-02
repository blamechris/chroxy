import { spawn } from 'node:child_process'
import { acquireStateOwner } from '../../src/state-owner.js'

// Started with fork() as a child; the arguments are its input.
// lint-ignore-entry-point-guard
const [dir, rawOptions = '{}'] = process.argv.slice(2)
const options = JSON.parse(rawOptions)
const send = message => { if (process.connected) process.send(message) }
let owner
let snapshot
// Stand in for the server's graceful signal handlers during a final write.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', ...(process.platform === 'win32' ? [] : ['SIGUSR2', 'SIGQUIT'])]) process.on(signal, () => send({ op: 'signal', signal }))
process.on('message', async message => {
  try {
    if (message.op === 'write' || message.op === 'sendSnapshot') {
      send({ op: 'writing', seq: message.seq })
      const ack = await owner.writer({ seq: message.seq, durable: true, bytes: Buffer.from(message.op === 'sendSnapshot' ? snapshot : message.text) })
      send({ op: 'ack', ...ack })
    } else if (message.op === 'snapshot') {
      snapshot = message.text
      send({ op: 'snapshot' })
    } else if (message.op === 'killKeeper') {
      process.kill(owner.status().keeperPid, 'SIGKILL')
    } else if (message.op === 'signalGroup') {
      process.kill(-process.pid, message.signal)
    } else if (message.op === 'children') {
      const code = `process.on('SIGHUP',()=>{});const fs=require('node:fs');const stop=${JSON.stringify(message.stop)};const timer=setInterval(()=>{if(fs.existsSync(stop)){clearInterval(timer);process.exit(0)}},20);setTimeout(()=>process.exit(0),15000).unref();console.log('state-owner-child-ready')`
      const provider = spawn(process.execPath, ['-e', code], { stdio: 'ignore', cwd: dir, windowsHide: true, detached: process.platform === 'win32' })
      provider.unref()
      let terminal
      let ptyError
      try {
        const imported = await import('node-pty')
        const pty = imported.default || imported
        terminal = pty.spawn(process.execPath, ['-e', code], { cwd: dir, env: process.env, name: 'xterm', cols: 80, rows: 24 })
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Terminal readiness deadline')), 2000)
          terminal.onData(data => {
            if (data.includes('state-owner-child-ready')) { clearTimeout(timer); resolve() }
          })
        })
      } catch (error) { ptyError = error.code || error.message }
      send({ op: 'children', providerPid: provider.pid, ptyPid: terminal?.pid, ptyError })
    } else if (message.op === 'close') {
      await owner.close()
      send({ op: 'closed' })
      process.disconnect()
    }
  } catch (error) { send({ op: 'error', detail: error.message }) }
})
try {
  const acquiring = acquireStateOwner({
    dir, mode: options.mode || 'once', _nodeArgs: [], _testKeeperArgs: options.keeperArgs || [],
    _spawn: (...args) => {
      if (options.inject) {
        // A Windows job would kill the helper before its IPC drain can run.
        if (options.inject.route && process.platform === 'win32') args[2].detached = true
        args[1].unshift('--import', new URL('./state-keeper-inject.mjs', import.meta.url).href)
        args[2].env.CHROXY_KEEPER_TEST = JSON.stringify(options.inject)
      }
      const child = spawn(...args)
      const sendRequest = child.send.bind(child)
      child.send = (message, callback) => sendRequest(message, error => {
        if (message.op === 'write') send({ op: 'sent', seq: message.seq })
        callback?.(error)
      })
      send({ op: 'keeper', keeperPid: child.pid })
      return child
    },
    onWaiting: value => send({ op: 'waiting', ...value }),
  })
  if (options.blockAfterSpawn) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, options.blockAfterSpawn)
  owner = await acquiring
  owner.onLost(reason => {
    send({ op: 'lost', reason })
    if (options.exitOnLost) setImmediate(() => process.exit(70))
  })
  send({ op: 'held', ...owner.status() })
} catch (error) {
  send({ op: 'refused', kind: error.kind, detail: error.detail })
  process.exitCode = error.exitCode || 1
  if (process.connected) process.disconnect()
}
