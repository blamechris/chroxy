/** Copy-only IO, sharing the direct scanner's nonblocking reader and budgets. */
import { lstatSync, statSync, realpathSync } from 'node:fs'
import { relative, isAbsolute, sep } from 'node:path'
import { newScan, readRegular, listDir, MAX_NESTED_DEPTH } from './folder-trust.js'

export const contained = (root, path) => {
  const rel = relative(root, path)
  return !isAbsolute(rel) && !rel.split(sep).includes('..')
}
const identity = (s) => `${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`

export function copyIO(limits = {}) {
  const scan = newScan(limits)
  const snapshots = new Map()
  const locations = new Map()
  const deadline = Date.now() + scan.limits.nestedBudgetMs
  const check = () => { if (Date.now() > deadline) throw new Error('copy budget') }
  const observe = (path) => {
    check()
    const st = lstatSync(path, { bigint: true })
    const value = identity(st)
    if (snapshots.has(path) && snapshots.get(path) !== value) throw new Error('path changed')
    snapshots.set(path, value)
    return st
  }
  const read = (path, maxBytes = scan.limits.maxFileBytes, noLink = false) => {
    const before = observe(path)
    if (noLink && !before.isFile()) throw new Error('regular file required')
    const real = realpathSync.native(path)
    observe(real)
    if (++scan.files > scan.limits.maxFiles) throw new Error('file budget')
    const oldMax = scan.limits.maxFileBytes
    scan.limits.maxFileBytes = maxBytes
    let result
    try { result = readRegular(path, scan) } finally { scan.limits.maxFileBytes = oldMax }
    if (!result || result.hard || scan.hard.length) throw new Error('copy read failed')
    observe(path)
    observe(real)
    if (realpathSync.native(path) !== real) throw new Error('link changed')
    return result.buf
  }
  return {
    observe, read, check,
    real: (path) => {
      observe(path)
      return realpathSync.native(path)
    },
    same: (a, b) => {
      const x = statSync(a, { bigint: true })
      const y = statSync(b, { bigint: true })
      return x.ino !== 0n && x.dev === y.dev && x.ino === y.ino
    },
    list: (path, depth = 0) => {
      if (depth > MAX_NESTED_DEPTH) throw new Error('depth budget')
      observe(path)
      const result = listDir(path, scan.nested, deadline)
      if (!result.entries) throw new Error('directory unreadable')
      observe(path)
      return result.entries
    },
    location: (path, accepts) => {
      // Ancestors also contain unrelated user activity. Bind their identity and the
      // relevant names, not the mtime of every unrelated sibling in /tmp or HOME.
      const read = () => {
        check()
        const st = lstatSync(path, { bigint: true })
        const result = listDir(path, scan.nested, deadline)
        if (!st.isDirectory() || !result.entries) throw new Error('ancestor unreadable')
        const entries = result.entries.filter((e) => accepts(e.name))
        return { key: `${st.dev}:${st.ino}:${entries.map((e) => e.name).join('\0')}`, entries }
      }
      const result = read()
      locations.set(path, () => { if (read().key !== result.key) throw new Error('ancestor changed') })
      return result.entries
    },
    verify: () => {
      for (const path of snapshots.keys()) observe(path)
      for (const verify of locations.values()) verify()
    },
  }
}
