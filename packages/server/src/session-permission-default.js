import { lstatSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { configDir } from './config-dir.js'
import { ALLOWED_PERMISSION_MODE_IDS } from './handler-utils.js'
import { readContainedBytesSync } from './utils/regular-file.js'

/** Read the desktop's local preference at session admission, without a restart. */
export function readDefaultPermissionMode(directory = configDir()) {
  try {
    const root = realpathSync(directory)
    const path = join(root, 'session-defaults.json')
    if (process.getuid) {
      const uid = process.getuid()
      const parent = statSync(root)
      const file = lstatSync(path)
      if (parent.uid !== uid || (parent.mode & 0o022) !== 0 ||
          !file.isFile() || file.uid !== uid || (file.mode & 0o022) !== 0) return 'approve'
    }
    const bytes = readContainedBytesSync(path, root, 1024)
    const mode = bytes && JSON.parse(bytes).defaultPermissionMode
    if (ALLOWED_PERMISSION_MODE_IDS.has(mode)) return mode
  } catch {
    // Missing, unreadable or malformed preferences select the safe default.
  }
  return 'approve'
}
