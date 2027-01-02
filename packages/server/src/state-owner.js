import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { keeperArgs, cleanEnv, keeperNodeOptions } from './runtime-preflight.js'

const keeperScript = fileURLToPath(new URL('./state-keeper.js', import.meta.url))
const EXIT_CODES = { contended: 75, unsupported: 78, error: 74 }

export class StateLockRefusal extends Error {
  constructor(kind, detail) {
    super(`Chroxy data-folder lock: ${kind}`)
    this.name = 'StateLockRefusal'
    this.kind = kind
    this.exitCode = EXIT_CODES[kind] ?? 74
    this.detail = detail
  }
}

// No production caller uses this until server startup acquires an owner in B2c.
export async function acquireStateOwner({
  dir, mode = 'once', onWaiting = () => {}, log = console,
  _spawn = spawn, _nodeArgs = process.execArgv, _testKeeperArgs = [],
  _now = () => performance.now(), _setTimeout = setTimeout, _clearTimeout = clearTimeout,
} = {}) {
  if (!isAbsolute(dir || '') || !['once', 'wait'].includes(mode)) throw new StateLockRefusal('error', 'Invalid data folder or lock mode')
  const deadline = (ms, expired, unref = false) => {
    let remaining = ms
    let paused = false
    let lastTick = _now()
    let timer, cancelled = false
    const arm = () => {
      timer = _setTimeout(tick, Math.min(1000, remaining))
      if (unref) timer?.unref?.()
    }
    const tick = () => {
      if (cancelled) return
      const now = _now()
      const gap = now - lastTick
      // The first pause gives the keeper a fresh period. Later ones count as one
      // tick, so a stuck keeper is always replaced.
      if (gap > 5000 && !paused) { paused = true; remaining = ms }
      else remaining -= gap > 5000 ? 1000 : gap
      lastTick = now
      if (remaining > 0) arm()
      else setImmediate(() => { if (!cancelled) expired() })
    }
    arm()
    return () => { cancelled = true; _clearTimeout(timer) }
  }
  for (;;) {
    try {
      try { mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch (error) { throw new StateLockRefusal('error', error.code || 'Folder creation failed') }
      return await startOwner()
    } catch (error) {
      if (mode !== 'wait') throw error
      onWaiting({ kind: error.kind, detail: error.detail })
      await new Promise(resolve => _setTimeout(resolve, 30000))
    }
  }

  function startOwner() {
    return new Promise((resolve, reject) => {
      let child
      try {
        child = _spawn(process.execPath, keeperArgs(_nodeArgs, keeperScript, [
          '--own', '--dir', dir, '--parent', String(process.pid), '--mode', mode, ..._testKeeperArgs,
        ]), {
          serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'], cwd: dir,
          env: cleanEnv(keeperNodeOptions(process.env.NODE_OPTIONS)), windowsHide: true,
        })
      } catch (error) { reject(new StateLockRefusal('error', error.code || 'Keeper spawn failed')); return }
      let held = false
      let lost = false
      let closing = false
      let closed = false
      let closeTask
      let acquisitionFinished = false
      let lostReason
      let support = { supported: 'unverified', reason: 'Lock not acquired' }
      let nextId = 0
      let cancelAcquisition, killTimer
      const pending = new Map()
      const listeners = new Set()
      let exited = false
      let exitResolve
      const exit = new Promise(done => { exitResolve = done })
      child.stderr?.on('data', data => log.warn(`state-keeper: ${data.toString().trimEnd()}`))
      child.stderr?.on('error', () => {})
      child.stderr?.unref?.()
      const refs = () => {
        const active = !acquisitionFinished || pending.size > 0 || (closing && !closed)
        child[active ? 'ref' : 'unref']?.()
        child.channel?.[active ? 'ref' : 'unref']?.()
      }
      const clearAcquisition = () => { cancelAcquisition?.(); acquisitionFinished = true }
      const killAndWait = () => {
        if (child.pid === undefined) return Promise.resolve()
        child.kill('SIGKILL')
        return Promise.race([exit, new Promise(done => { killTimer = _setTimeout(done, 2000) })]).finally(() => {
          _clearTimeout(killTimer)
          if (!exited) {
            const channel = child.channel
            if (child.connected) child.disconnect()
            child.unref?.()
            channel?.unref?.()
            child.stderr?.unref?.()
            log.warn('state-keeper: helper was not reaped after SIGKILL')
          }
        })
      }
      const failAcquisition = async (kind, detail) => {
        if (acquisitionFinished) return
        clearAcquisition()
        // Keep the process referenced until reaping or the bounded kill wait.
        await killAndWait()
        reject(new StateLockRefusal(kind, detail))
      }
      const settle = (key, ack) => {
        const request = pending.get(key)
        if (!request) return
        pending.delete(key)
        request.cancelDeadline()
        request.resolve(ack)
        refs()
      }
      const lose = (reason) => {
        if (lost || (closing && pending.size === 0)) return
        lost = true
        held = false
        lostReason = reason
        for (const key of pending.keys()) settle(key, { result: 'failed', error: 'owner-lost', durabilityUnconfirmed: null })
        for (const listener of listeners) {
          try { listener(reason) } catch (error) { log.error(error) }
        }
        refs()
      }
      const request = (message, key) => {
        if (lost || closing || !child.connected) return Promise.resolve({ result: 'failed', error: 'owner-lost', durabilityUnconfirmed: null })
        if (pending.has(key)) return Promise.resolve({ result: 'superseded', durabilityUnconfirmed: null })
        return new Promise(done => {
          const cancelDeadline = deadline(120000, () => {
            child.kill('SIGKILL')
            lose('acknowledgement-timeout')
          }, true)
          pending.set(key, { resolve: done, cancelDeadline })
          refs()
          try {
            child.send(message, error => {
              if (error) settle(key, { result: 'failed', error: 'send-failed', durabilityUnconfirmed: null })
            })
          } catch {
            settle(key, { result: 'failed', error: 'send-failed', durabilityUnconfirmed: null })
          }
        })
      }
      const owner = {
        writer({ seq, durable, bytes }) {
          return request({ op: 'write', seq, durable, bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes) }, `seq:${seq}`)
        },
        discardCorruptMain(identity) {
          const id = ++nextId
          const values = Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs'].map(key => [key, String(identity[key])]))
          return request({ op: 'discardCorruptMain', id, ...values }, `id:${id}`)
        },
        status() {
          return { held, ...support, keeperPid: child.pid, lost, restoredFrom: null }
        },
        onLost(listener) {
          if (lost) { listener(lostReason); return () => {} }
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        close() {
          if (closeTask) return closeTask
          closing = true
          refs()
          closeTask = (async () => {
            // Closing rejects new work immediately and drains everything accepted.
            await Promise.all([...pending.values()].map(value => new Promise(done => {
              const original = value.resolve
              value.resolve = ack => { original(ack); done() }
            })))
            held = false
            if (child.connected) child.disconnect()
            if (!exited) {
              let timer
              await Promise.race([exit, new Promise(done => { timer = _setTimeout(done, 2000) })])
              _clearTimeout(timer)
              if (!exited) await killAndWait()
            }
            closed = true
            refs()
          })()
          return closeTask
        },
      }
      child.on('message', message => {
        if (message?.op === 'held' && !acquisitionFinished) {
          if (message.version !== 1 || ![true, false, 'unverified'].includes(message.supported)) {
            void failAcquisition('error', 'Unsupported keeper protocol')
            return
          }
          clearAcquisition()
          held = true
          support = { supported: message.supported, reason: message.reason }
          if (support.supported === 'unverified') log.info?.(`Data folder lock support is unverified: ${support.reason}`)
          if (support.supported === false) log.warn("This data folder is on a network drive, where Chroxy can't reliably stop a second server. Run only one Chroxy server on it.")
          resolve(owner)
          refs()
        } else if (message?.op === 'waiting' && !acquisitionFinished) {
          cancelAcquisition?.()
          cancelAcquisition = deadline(120000, () => {
            log.warn('state-keeper: waiting helper stopped answering; restarting it')
            void failAcquisition('error', 'Waiting keeper stopped answering')
          })
          onWaiting({ kind: message.kind, detail: message.detail })
        } else if (message?.op === 'refused' && !acquisitionFinished) {
          void failAcquisition(EXIT_CODES[message.kind] ? message.kind : 'error', message.detail)
        } else if (message?.op === 'ack' && held && Number.isSafeInteger(message.seq ?? message.id) && (message.seq ?? message.id) > 0 && ['published', 'superseded', 'failed'].includes(message.result)) {
          settle(message.seq !== undefined ? `seq:${message.seq}` : `id:${message.id}`, message)
        } else if (message?.op === 'lost') {
          lose(message.reason)
        }
      })
      child.on('error', error => {
        if (!acquisitionFinished) void failAcquisition('error', error.code || 'Keeper error')
        else lose('keeper-error')
      })
      child.on('disconnect', () => {
        if (!acquisitionFinished) void failAcquisition('error', 'Keeper disconnected before held')
        else lose('keeper-disconnected')
      })
      child.on('exit', () => {
        exited = true
        exitResolve()
        if (!acquisitionFinished) void failAcquisition('error', 'Keeper exited before held')
        else lose('keeper-exited')
      })
      cancelAcquisition = deadline(7000, () => { void failAcquisition('error', 'Keeper did not answer within 7 seconds') })
      refs()
    })
  }
}
