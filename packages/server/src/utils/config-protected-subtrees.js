import { join } from 'node:path'

// The config-root subtrees that are protected as a whole: the session archive
// (other sessions' transcripts) and the daemon's own log directory. One list,
// read by the file-operation rules (ws-file-ops/common.js) and by the
// permission floor, so both judge the same subtrees.
export const CONFIG_ARCHIVE_SUBTREE = 'archive'
export const CONFIG_LOGS_SUBTREE = 'logs'
export const CONFIG_PROTECTED_SUBTREES = Object.freeze([CONFIG_ARCHIVE_SUBTREE, CONFIG_LOGS_SUBTREE])

/**
 * Each protected subtree spelled under `root`. A caller resolves each of these
 * with its own resolver and judges a target against both the spelling and the
 * resolved form, so a subtree that is a link to a directory elsewhere is
 * covered at its target too.
 * @param {string} root
 * @returns {string[]}
 */
export function configProtectedSubtreePaths(root) {
  return CONFIG_PROTECTED_SUBTREES.map((name) => join(root, name))
}
