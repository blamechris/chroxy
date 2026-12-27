import { spawn } from 'node:child_process'
import { fstat } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { promisify } from 'node:util'
import { posix, win32 } from 'node:path'
import { makeIsPathWithin } from './path-containment.js'

const PROBE_TIMEOUT_MS = 5000
const PROBE_OUTPUT_MAX_BYTES = 64 * 1024
const fstatAsync = promisify(fstat)
const isWithinWindowsRoot = makeIsPathWithin(win32)

function probeError(message, code = 'EOPENEDPATH') {
  return Object.assign(new Error(`opened-file identity probe: ${message}`), { code })
}

function runBoundedProbe(command, args, options, spawnProcess = spawn) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnProcess(command, args, options)
    } catch (err) {
      reject(probeError(`helper could not start (${err.code || err.message})`))
      return
    }
    const stdout = []
    const stderr = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let failure = null
    let settled = false
    let forceTimer = null
    let timer = null
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (forceTimer) clearTimeout(forceTimer)
      if (err) reject(err)
      else resolve(value)
    }
    const stop = (err) => {
      if (failure) return
      failure = err
      try { child.kill() } catch { /* best-effort */ }
      forceTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* best-effort */ }
        finish(failure)
      }, 250)
      forceTimer.unref?.()
    }
    const collect = (chunks, kind) => (chunk) => {
      const bytes = Buffer.byteLength(chunk)
      if (kind === 'stdout') stdoutBytes += bytes
      else stderrBytes += bytes
      if (stdoutBytes > PROBE_OUTPUT_MAX_BYTES || stderrBytes > PROBE_OUTPUT_MAX_BYTES) {
        stop(probeError('helper output exceeded its bound'))
        return
      }
      chunks.push(Buffer.from(chunk))
    }
    if (!child.stdout || !child.stderr) {
      stop(probeError('helper pipes were unavailable'))
    } else {
      child.stdout.on('data', collect(stdout, 'stdout'))
      child.stderr.on('data', collect(stderr, 'stderr'))
    }
    child.once('error', err => finish(probeError(`helper failed (${err.code || err.message})`)))
    child.once('close', (code, signal) => {
      if (failure) return finish(failure)
      if (code !== 0 || signal) return finish(probeError(`helper exited unsuccessfully (${signal || code})`))
      finish(null, {
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      })
    })
    timer = setTimeout(() => {
      const diagnostic = Buffer.concat(stderr).toString('utf8').slice(0, 1024).trim()
      stop(probeError(`helper timed out${diagnostic ? `: ${diagnostic}` : ''}`))
    }, PROBE_TIMEOUT_MS)
    timer.unref?.()
  })
}

export function parseLsofOpenedFilePath(stdout, { pid, fd }) {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > PROBE_OUTPUT_MAX_BYTES) {
    throw probeError('lsof returned invalid or oversized output')
  }
  const fields = stdout.split(/[\0\r\n]+/).filter(Boolean)
  if (fields.length !== 3) throw probeError('lsof returned malformed fields')
  if (fields[0] !== `p${pid}`) throw probeError('lsof returned the wrong process')
  if (fields[1] !== `f${fd}`) throw probeError('lsof returned the wrong descriptor')
  if (!fields[2].startsWith('n') || fields[2].length === 1 || fields[2].includes('\0')) {
    throw probeError('lsof returned an invalid path field')
  }
  const path = fields[2].slice(1)
  if (!posix.isAbsolute(path)) throw probeError('lsof returned a non-absolute path')
  return path
}

export function normalizeWindowsFinalPath(path) {
  if (typeof path !== 'string' || !path) throw probeError('Windows helper returned an empty path')
  let normalized = path
  if (normalized.slice(0, 8).toLowerCase() === '\\\\?\\unc\\') normalized = `\\\\${normalized.slice(8)}`
  else if (normalized.startsWith('\\\\?\\')) normalized = normalized.slice(4)
  if (!win32.isAbsolute(normalized)) throw probeError('Windows helper returned a non-absolute path')
  return win32.normalize(normalized)
}

/*
 * Windows needs an identity proof, not a descriptor's unique final pathname:
 * instruction-policy only compares that pathname with the expected file under
 * its already-canonical root, before AND after reading the same descriptor.
 * Use native fstat/lstat with bigint dev + ino (volume + file index); zero,
 * missing or non-bigint identities are ambiguous and are refused. This keeps
 * index-less FAT/exFAT and unsupported redirectors closed, like openNoFollow.
 * A hard link at the expected in-root path is the same file, so identity is the
 * relevant property; a restored parent pointing at a different file is not.
 *
 * lstat checks the root and every component, including the leaf, for symlinks
 * and junctions. Node's fs.symlink docs classify Windows 'junction' as a symlink
 * type; the Windows junction test pins lstat().isSymbolicLink() for that type.
 * Native realpath additionally refuses redirects
 * outside the expected path from other reparse types. Recheck component
 * identities in reverse after realpath to refuse observed changes during the
 * walk. Comparing the descriptor with the leaf closes the open/stat window,
 * including a parent swapped for open and restored before verification. No
 * path-based observation locks the namespace against later renames; the fd
 * stays pinned, and the caller repeats this proof after reading before using
 * any bytes. No failure falls back to a path-only or helper-only check.
 *
 * This avoids PowerShell startup, Add-Type, CLM, environment and timeout costs.
 * A cached executable adds a writable-artifact/provenance problem. A persistent
 * PowerShell process cannot consume a later fd via spawn's inherited stdio;
 * it needs native DuplicateHandle IPC and lifecycle management. Neither is
 * safer or simpler than native fs calls, which need no helper at all.
 */
async function verifyWindowsOpenedFile(fd, { instructionRoot, expectedPath, fstatFile, lstatFile, realpathFile }) {
  if (typeof instructionRoot !== 'string' || typeof expectedPath !== 'string') {
    throw probeError('Windows verification requires an instruction root and expected path')
  }
  const root = normalizeWindowsFinalPath(instructionRoot)
  const path = normalizeWindowsFinalPath(expectedPath)
  if (!isWithinWindowsRoot(path, root) || path.toLowerCase() === root.toLowerCase()) {
    throw probeError('expected path is not a file inside the instruction root')
  }
  const identity = (st) => {
    if (typeof st.dev !== 'bigint' || st.dev < 0n || typeof st.ino !== 'bigint' || st.ino <= 0n) {
      throw probeError('unreliable Windows file identity (volume or file index unavailable)')
    }
    return st
  }
  const sameIdentity = (a, b) => a.dev === b.dev && a.ino === b.ino
  try {
    const opened = identity(await fstatFile(fd, { bigint: true }))
    if (!opened.isFile()) throw probeError('opened descriptor is not a regular file')
    const components = [root]
    for (const part of win32.relative(root, path).split(win32.sep)) {
      components.push(win32.join(components.at(-1), part))
    }
    const inspect = async (component, leaf) => {
      const st = identity(await lstatFile(component, { bigint: true }))
      if (st.isSymbolicLink()) throw probeError('expected path contains a symlink or junction')
      if (leaf ? !st.isFile() : !st.isDirectory()) {
        throw probeError('expected path contains an unsupported file type')
      }
      return st
    }
    const snapshots = []
    for (let i = 0; i < components.length; i++) {
      snapshots.push(await inspect(components[i], i === components.length - 1))
    }
    if (!sameIdentity(opened, snapshots.at(-1))) {
      throw probeError('opened outside its verified instruction path (identity mismatch at expected path)')
    }
    const canonical = normalizeWindowsFinalPath(await realpathFile(path))
    if (canonical.toLowerCase() !== path.toLowerCase()) {
      throw probeError('expected path resolved outside its verified path (reparse redirect)')
    }
    for (let i = components.length - 1; i >= 0; i--) {
      const current = await inspect(components[i], i === components.length - 1)
      if (!sameIdentity(current, snapshots[i])) throw probeError('expected path component changed during verification')
    }
    return path
  } catch (err) {
    if (err.code === 'EOPENEDPATH') throw err
    throw probeError(`Windows stat verification failed (${err.code || 'unknown'}: ${err.message})`)
  }
}

export async function resolveOpenedFilePath(fd, {
  platform = process.platform,
  pid = process.pid,
  realpathFile = realpath,
  runProbe = runBoundedProbe,
  spawnProcess = spawn,
  instructionRoot,
  expectedPath,
  fstatFile = fstatAsync,
  lstatFile = lstat,
} = {}) {
  if (!Number.isSafeInteger(fd) || fd < 0) throw probeError('descriptor must be a non-negative safe integer')
  if (platform === 'linux') {
    try {
      return await realpathFile(`/proc/self/fd/${fd}`)
    } catch (err) {
      throw probeError(`procfs query failed (${err.code || err.message})`)
    }
  }
  if (platform === 'darwin') {
    const result = await runProbe(
      '/usr/sbin/lsof',
      ['-a', '-p', String(pid), '-d', String(fd), '-Fpnf0'],
      { env: { LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] },
      spawnProcess,
    )
    return parseLsofOpenedFilePath(result.stdout, { pid, fd })
  }
  if (platform === 'win32') {
    return verifyWindowsOpenedFile(fd, { instructionRoot, expectedPath, fstatFile, lstatFile, realpathFile })
  }
  throw probeError(`platform '${platform}' has no supported opened-file path query`, 'ENOSYS')
}
