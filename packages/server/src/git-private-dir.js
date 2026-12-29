import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { configPath } from './config-dir.js'

/** Verify a daemon-owned directory without following a final symlink. */
export function verifyPrivateGitDir(path, { empty = false } = {}) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      // Windows reports synthetic POSIX mode bits; access there comes from the
      // directory's inherited ACL under the user's profile.
      (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o700) || (empty && readdirSync(path).length !== 0)) {
    throw new Error('Git private directory is unavailable')
  }
  return path
}

/** Recreate the unused hooks directory whenever its contents or metadata change. */
export function emptyGitHooksDir() {
  const path = configPath('git-empty-hooks')
  try { return verifyPrivateGitDir(path, { empty: true }) } catch {
    mkdirSync(configPath(), { recursive: true, mode: 0o700 })
    rmSync(path, { recursive: true, force: true })
    mkdirSync(path, { mode: 0o700 })
    return verifyPrivateGitDir(path, { empty: true })
  }
}

/** Each operation starts with a verified empty directory below the config root. */
export function createPrivateGitTempDir() {
  mkdirSync(configPath(), { recursive: true, mode: 0o700 })
  const path = mkdtempSync(configPath('git-temp-'))
  try { return verifyPrivateGitDir(path, { empty: true }) } catch (err) {
    rmSync(path, { recursive: true, force: true })
    throw err
  }
}
