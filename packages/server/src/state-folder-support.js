import { execFile } from 'node:child_process'
import { statfs as readStatfs, realpath as readRealpath } from 'node:fs/promises'
import path from 'node:path'

const LOCAL_TYPES = new Set([0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0xf2f52010, 0x01021994])
const NETWORK_TYPES = new Set([0x6969, 0xff534d42, 0xfe534d42])
const unknown = reason => ({ supported: 'unverified', reason })

function readMount({ signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile('/sbin/mount', [], { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', signal, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

function classifyMount(dir, output) {
  const target = path.posix.resolve(dir)
  let best
  for (const line of output.split('\n')) {
    const match = /^.+ on (.+) \(([^)]+)\)$/.exec(line)
    if (!match) continue
    const point = match[1].replace(/\\([0-7]{3})/g, (_, digits) => String.fromCharCode(parseInt(digits, 8)))
    if (!(target === point || target.startsWith(point === '/' ? '/' : `${point}/`))) continue
    if (best && best.point.length >= point.length) continue
    best = { point, flags: match[2].split(',').map(value => value.trim().toLowerCase()) }
  }
  if (!best) return unknown('No matching mount point')
  const [type] = best.flags
  if (['nfs', 'smbfs', 'afpfs', 'webdav'].includes(type)) return { supported: false, reason: `Network filesystem (${type})` }
  if (['apfs', 'hfs'].includes(type) && best.flags.includes('local')) return { supported: true, reason: `Local filesystem (${type})` }
  return unknown(`Unverified filesystem (${type})`)
}

async function existingParent(dir, probe) {
  for (let current = dir; ; current = path.dirname(current)) {
    try { return await probe(current) } catch (error) {
      if (error.code !== 'ENOENT' || current === path.dirname(current)) throw error
    }
  }
}

// Built-ins only: this module also runs inside the state keeper.
export async function classifyFolder(dir, { platform = process.platform, mount = readMount, statfs = readStatfs, realpath = readRealpath, timeoutMs = 2000 } = {}) {
  const controller = new AbortController()
  const limit = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(2000, timeoutMs)) : 2000
  let timer
  try {
    return await Promise.race([
      Promise.resolve().then(async () => {
        if (platform === 'win32') {
          return /^(?:\\\\|\/\/)/.test(dir)
            ? { supported: false, reason: 'Network filesystem (UNC path)' }
            : unknown('Windows filesystem has not been verified')
        }
        if (platform === 'darwin') {
          const [target, mounts] = await Promise.all([existingParent(dir, realpath), mount({ signal: controller.signal, timeoutMs: limit })])
          return classifyMount(target, mounts)
        }
        if (platform === 'linux') {
          const { type } = await existingParent(dir, statfs)
          const number = typeof type === 'bigint' ? Number(type) : type
          if (NETWORK_TYPES.has(number)) return { supported: false, reason: 'Network filesystem (statfs)' }
          if (LOCAL_TYPES.has(number)) return { supported: true, reason: 'Local filesystem (statfs)' }
          return unknown('Filesystem type has not been verified')
        }
        return unknown('Platform has not been verified')
      }),
      new Promise(resolve => {
        timer = setTimeout(() => {
          resolve(unknown('Filesystem classification timed out'))
          controller.abort()
        }, limit)
      }),
    ])
  } catch {
    return unknown('Filesystem classification failed')
  } finally {
    clearTimeout(timer)
  }
}
