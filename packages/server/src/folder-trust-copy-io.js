/** Copy-only IO, sharing the direct scanner's nonblocking reader and budgets. */
import { lstatSync, statSync, realpathSync } from 'node:fs'
import { basename, join, relative, isAbsolute, sep } from 'node:path'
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
    location: (path, names) => {
      // Folders above a checkout can hold tens of thousands of unrelated entries, so ask
      // for each name directly: that is also how Claude opens them, and it leaves spelling
      // to the filesystem. Bind the folder's identity and which of the names it has.
      const read = () => {
        check()
        const st = lstatSync(path, { bigint: true })
        if (!st.isDirectory()) throw new Error('ancestor unreadable')
        const found = names.filter((name) => lstatSync(join(path, name), { throwIfNoEntry: false }))
        return { key: `${st.dev}:${st.ino}:${found.join('\0')}`, found }
      }
      const result = read()
      locations.set(path, () => { if (read().key !== result.key) throw new Error('ancestor changed') })
      // The name as the folder spells it, so a file has one key however it is reached.
      return result.found.map((name) => {
        const child = join(path, name)
        return lstatSync(child).isSymbolicLink() ? name : basename(realpathSync.native(child))
      })
    },
    verify: () => {
      for (const path of snapshots.keys()) observe(path)
      for (const verify of locations.values()) verify()
    },
  }
}
