/** A checkout supplies only a pointer. Trust comes from the main admin back-link. */
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { copyIO } from './folder-trust-copy-io.js'

const decoder = new TextDecoder('utf-8', { fatal: true })
function pathText(buf) {
  const text = decoder.decode(buf)
  if (!text || text.includes('\0') || /[\r\n]/.test(text.replace(/\r?\n$/, ''))) throw new Error('invalid admin path')
  return text.replace(/\r?\n$/, '')
}

/** Cheap preflight only. It grants nothing and performs no recursive scan. */
export function mightBeWorktree(cwd, platform = process.platform) {
  if (platform === 'win32') return false
  try {
    const s = lstatSync(join(cwd, '.git'))
    return s.isFile() && s.size <= 4096
  } catch { return false }
}

/** null is never proof. The same IO snapshot is verified again after the copy walk. */
export function proveWorktree(cwd, { io = copyIO(), platform = process.platform } = {}) {
  if (platform === 'win32') return null
  try {
    const worktree = io.real(cwd)
    const dotGit = join(worktree, '.git')
    const pointer = pathText(io.read(dotGit, 4096, true))
    if (!pointer.startsWith('gitdir: ')) return null
    const requested = resolve(worktree, pointer.slice(8))
    const admin = io.real(requested)
    const common = io.real(resolve(admin, pathText(io.read(join(admin, 'commondir'), 4096, true))))
    const main = dirname(common)
    if (basename(common) !== '.git' || !io.observe(common).isDirectory()) return null
    const worktrees = join(common, 'worktrees')
    if (!io.observe(worktrees).isDirectory() || !io.observe(admin).isDirectory()) return null
    // Identity comparison accepts the filesystem's case aliases, without lowercasing keys.
    if (!io.same(dirname(admin), worktrees) || !io.same(join(main, '.git'), common)) return null
    // Validate the path before realpath too: a symlinked admin component cannot be proof.
    if (!io.same(dirname(requested), worktrees) || !io.same(dirname(dirname(requested)), common)) return null
    for (const p of [join(main, '.git'), worktrees, requested, dirname(requested), dirname(dirname(requested))]) {
      if (io.observe(p).isSymbolicLink()) return null
    }
    const backPath = join(admin, 'gitdir')
    const back = resolve(admin, pathText(io.read(backPath, 4096, true)))
    if (!io.same(back, dotGit) || io.real(back) !== io.real(dotGit)) return null
    if (io.same(main, worktree)) return null
    const st = io.observe(backPath)
    io.verify()
    return { main, worktree, admin, worktreeId: `${admin}:${st.dev}:${st.ino}:${st.birthtimeNs}` }
  } catch { return null }
}

/** A failed worktree proof says nothing about a saved revocation's lifetime.
 * Read its main-owned back-link independently. Move/repair may rewrite the inode;
 * retain the deny if the back-link still names this folder or a proved worktree
 * in the same admin slot. Ambiguous identities are retained, never discarded.
 */
export function denyRecordState(record) {
  const match = /^(.*):([0-9]+):([0-9]+):([0-9]+)$/.exec(record.worktreeId)
  if (!match) return { obsolete: false }
  const admin = match[1]
  const backPath = join(admin, 'gitdir')
  let st
  try { st = lstatSync(backPath, { bigint: true }) } catch (error) {
    return { admin, obsolete: error.code === 'ENOENT' || error.code === 'ENOTDIR' }
  }
  if (!st.isFile()) return { admin, obsolete: false }
  if (`${admin}:${st.dev}:${st.ino}:${st.birthtimeNs}` === record.worktreeId) return { admin, obsolete: false }
  try {
    const io = copyIO({ nestedBudgetMs: 50 })
    const back = resolve(admin, pathText(io.read(backPath, 4096, true)))
    const currentPath = dirname(back)
    io.verify()
    if (back === join(record.path, '.git')) return { admin, currentPath, obsolete: false }
    const proof = proveWorktree(currentPath, { io })
    // A failed proof may be transient; only a positively different back-link
    // identity that names a different proved admin slot establishes replacement.
    return { admin, currentPath, obsolete: !!proof && proof.admin !== admin }
  } catch { return { admin, obsolete: false } }
}

export function hasWorktreeDeny(records, path, proof) {
  return records.some((record) => {
    if (record.kind !== 'deny') return false
    const state = denyRecordState(record)
    return !state.obsolete && (record.path === path || (proof && state.admin === proof.admin) || state.currentPath === path)
  })
}

const isAbsent = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR'

/** The identity to save when `path` is revoked, or null for a folder that is not a
 * worktree. A failed proof must not make a revocation temporary, so this also asks each
 * approved main folder which worktrees it owns, and denies by path when unsure.
 */
export function worktreeIdForDeny(path, records, platform = process.platform) {
  if (platform === 'win32') return null // copies are never trusted there
  const proof = proveWorktree(path)
  if (proof) return proof.worktreeId
  let unsure = false
  for (const main of records.filter((r) => r.kind === 'copyset').map((r) => r.path)) {
    const slots = join(main, '.git', 'worktrees')
    let names = []
    try { names = readdirSync(slots) } catch (error) { unsure ||= !isAbsent(error) }
    for (const name of names) {
      try {
        const admin = join(realpathSync.native(slots), name)
        const back = resolve(admin, pathText(copyIO().read(join(admin, 'gitdir'), 4096, true)))
        if (dirname(back) !== path && realpathSync.native(dirname(back)) !== path) continue
        const st = lstatSync(join(admin, 'gitdir'), { bigint: true })
        return `${admin}:${st.dev}:${st.ino}:${st.birthtimeNs}`
      } catch (error) { unsure ||= !isAbsent(error) }
    }
  }
  try { unsure ||= !lstatSync(join(path, '.git')).isDirectory() } catch (error) { unsure ||= !isAbsent(error) }
  return unsure ? 'unverified' : null
}
