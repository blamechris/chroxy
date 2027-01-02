/** Check the current on-disk link of a session's recorded isolated worktree. */
import { lstatSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { readBoundedFile } from './utils/small-file.js'

function smallPath(file, prefix = '') {
  const read = readBoundedFile(file)
  if (read.state !== 'ok') return null
  const text = read.raw.replace(/\r?\n$/, '')
  if (!text.startsWith(prefix)) return null
  const value = text.slice(prefix.length)
  return value && !/[\r\n\0]/.test(value) ? resolve(dirname(file), value) : null
}

function linkedCommon(worktree, realpath) {
  const dotgit = join(worktree, '.git')
  const gitdir = smallPath(dotgit, 'gitdir: ')
  if (!gitdir) return null
  const back = smallPath(join(gitdir, 'gitdir'))
  if (!back || realpath(back) !== realpath(dotgit)) return null
  const common = smallPath(join(gitdir, 'commondir'))
  if (!common) return null
  const resolved = realpath(common)
  return lstatSync(resolved).isDirectory() ? resolved : null
}

export function checkedWorktreeOrigin(entry, sessionId, worktreeBase, realpath) {
  const { worktreePath, worktreeRepoDir: origin } = entry ?? {}
  if (typeof origin !== 'string' || !isAbsolute(origin)
    || typeof worktreePath !== 'string' || !isAbsolute(worktreePath)
    || worktreePath !== resolve(worktreeBase, sessionId)
    || (entry.cwd ?? entry.session?.cwd) !== worktreePath) return null
  try {
    // Old saved spellings containing links or dot segments do not become grants.
    if (realpath(origin) !== origin) return null
    const common = linkedCommon(worktreePath, realpath)
    if (!common) return null
    for (let folder = origin; ; folder = dirname(folder)) {
      const dotgit = join(folder, '.git')
      let stat
      try { stat = lstatSync(dotgit) } catch (error) {
        if (error.code !== 'ENOENT') return null
      }
      if (stat) {
        const originCommon = stat.isDirectory() ? realpath(dotgit)
          : stat.isFile() ? linkedCommon(folder, realpath) : null
        return originCommon === common ? origin : null
      }
      if (dirname(folder) === folder) return null
    }
  } catch { return null }
}
