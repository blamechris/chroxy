import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { configPath } from './config-dir.js'
import { stampWindowsAclStrict } from './platform.js'

/** Verify a daemon-owned directory without following a final symlink. */
export function verifyPrivateGitDir(path, { empty = false } = {}) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      // Windows reports synthetic POSIX mode bits; access there is restricted
      // to the current user with an ACL stamped when the directory is created.
      (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o700) || (empty && readdirSync(path).length !== 0)) {
    throw new Error('Git private directory is unavailable')
  }
  return path
}

/**
 * Windows ignores directory mode bits, so a new private directory gets an
 * owner-only ACL instead. A directory whose ACL cannot be set is removed and
 * refused rather than used with the ACL it inherited from a shared parent.
 */
function restrictToOwner(path, { onWindows = process.platform === 'win32', stamp = stampWindowsAclStrict } = {}) {
  if (!onWindows) return path
  try { stamp(path, { inherit: true }) } catch {
    rmSync(path, { recursive: true, force: true })
    throw new Error('Git private directory is unavailable')
  }
  return path
}

/** Recreate the unused hooks directory whenever its contents or metadata change. */
export function emptyGitHooksDir(options) {
  const path = configPath('git-empty-hooks')
  try { return verifyPrivateGitDir(path, { empty: true }) } catch {
    mkdirSync(configPath(), { recursive: true, mode: 0o700 })
    rmSync(path, { recursive: true, force: true })
    mkdirSync(path, { mode: 0o700 })
    restrictToOwner(path, options)
    return verifyPrivateGitDir(path, { empty: true })
  }
}

/** Each operation starts with a verified empty directory below the config root. */
export function createPrivateGitTempDir(options) {
  mkdirSync(configPath(), { recursive: true, mode: 0o700 })
  const path = mkdtempSync(configPath('git-temp-'))
  restrictToOwner(path, options)
  try { return verifyPrivateGitDir(path, { empty: true }) } catch (err) {
    rmSync(path, { recursive: true, force: true })
    throw err
  }
}
