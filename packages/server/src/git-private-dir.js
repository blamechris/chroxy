import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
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

const WINDOWS_HOOKS_PREFIX = 'git-empty-hooks'
let windowsHooksDir
let exitCleanupRegistered = false

/** Remove a folder this process created; a link is unlinked, never followed. */
function removeOwnFolder(path) {
  try { rmSync(path, { recursive: !lstatSync(path).isSymbolicLink(), force: true }) } catch { /* best effort */ }
}

/** Exit handler body: drop the folder this process created, if any. */
export function removeOwnWindowsHooksDir() {
  const path = windowsHooksDir
  windowsHooksDir = undefined
  if (path) removeOwnFolder(path)
}

/**
 * Windows cannot verify a reused folder's owner or ACL, so the unused hooks
 * directory there is never a fixed, pre-existing name: each process creates its
 * own unpredictable folder, restricts it to the owner and caches it. The old
 * fixed-name folder from earlier builds is removed when this user can delete
 * it. A process removes only folders it created itself (when replacing its
 * cache and at exit); folders of other running processes are left alone, and a
 * crash may leave an empty folder behind.
 *
 * The config folder must be private to the user. An account that can write it
 * can already change what Chroxy runs, so this folder does not try to defend
 * against that.
 */
function windowsEmptyHooksDir(options) {
  const root = configPath()
  if (windowsHooksDir && dirname(windowsHooksDir) === root) {
    try { return verifyPrivateGitDir(windowsHooksDir, { empty: true }) } catch { /* recreate below */ }
  }
  removeOwnWindowsHooksDir()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = mkdtempSync(configPath(`${WINDOWS_HOOKS_PREFIX}-`))
  restrictToOwner(path, options)
  try { verifyPrivateGitDir(path, { empty: true }) } catch (err) {
    rmSync(path, { recursive: true, force: true })
    throw err
  }
  removeOwnFolder(configPath(WINDOWS_HOOKS_PREFIX))
  windowsHooksDir = path
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true
    process.once('exit', removeOwnWindowsHooksDir)
  }
  return path
}

/** Recreate the unused hooks directory whenever its contents or metadata change. */
export function emptyGitHooksDir(options) {
  if (options?.onWindows ?? process.platform === 'win32') return windowsEmptyHooksDir(options)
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
