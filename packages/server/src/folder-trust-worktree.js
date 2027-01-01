/** A checkout supplies only a pointer. Trust comes from the main admin back-link. */
import { lstatSync } from 'node:fs'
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
    const commonText = pathText(io.read(join(admin, 'commondir'), 4096, true))
    const common = io.real(resolve(admin, commonText))
    const main = dirname(common)
    if (basename(common) !== '.git' || !io.observe(common).isDirectory()) return null
    const worktrees = join(common, 'worktrees')
    if (!io.observe(worktrees).isDirectory() || !io.observe(admin).isDirectory()) return null
    // Identity comparison accepts the filesystem's case aliases, without lowercasing keys.
    if (!io.same(dirname(admin), worktrees) || !io.same(join(main, '.git'), common)) return null
    // Validate the path before realpath too: a symlinked admin component cannot be proof.
    if (!io.same(dirname(requested), worktrees) || !io.same(dirname(dirname(requested)), common)) return null
    // The repository folder must be written exactly as .git.
    if (basename(resolve(requested, commonText.trim())) !== '.git') return null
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

/** Whether something is at `path`; `unsure` is the answer when that cannot be read. */
function isPresent(path, unsure = true) {
  try {
    lstatSync(path)
    return true
  } catch (error) { return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : unsure }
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
  // While a worktree still sits at the revoked path, nothing found elsewhere ends the deny.
  const stillThere = isPresent(join(record.path, '.git'))
  try { st = lstatSync(backPath, { bigint: true }) } catch (error) {
    // Gone means removed only while main's own repository is there to say so: main may be
    // moved, or on a volume that is not mounted right now.
    const mainPresent = isPresent(join(dirname(dirname(admin)), 'HEAD'), false)
    return { admin, obsolete: !stillThere && mainPresent && (error.code === 'ENOENT' || error.code === 'ENOTDIR') }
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
    return { admin, currentPath, obsolete: !stillThere && !!proof && proof.admin !== admin }
  } catch { return { admin, obsolete: false } }
}

export function hasWorktreeDeny(records, path, proof) {
  return records.some((record) => {
    if (record.kind !== 'deny') return false
    const state = denyRecordState(record)
    return !state.obsolete && (record.path === path || (proof && state.admin === proof.admin) || state.currentPath === path)
  })
}

/** The deny to save when `path` is revoked. A proved worktree is denied by identity, so
 * the deny follows a move and ends with the worktree. Anything else is denied by path until
 * it is trusted again: a check that fails today may pass tomorrow, so a failure is never
 * a reason to save nothing.
 */
export function denyFor(path) {
  return { v: 3, kind: 'deny', path, worktreeId: proveWorktree(path)?.worktreeId ?? 'unverified' }
}
