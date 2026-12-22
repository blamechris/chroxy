import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { configDir } from './config-dir.js'
import { ALLOWED_PERMISSION_MODE_IDS } from './handler-utils.js'
import { writeFileRestricted } from './platform.js'
import { readContainedBytesSync } from './utils/regular-file.js'

const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const TRANSCRIPT_SOURCE = /^[a-z0-9][a-z0-9-]{0,63}$/i

function trustedDirectory(path) {
  const stat = statSync(path)
  return stat.isDirectory() && (!process.getuid || (stat.uid === process.getuid() && (stat.mode & 0o022) === 0))
}

function readPermissionFile(root, name, maxBytes) {
  const path = join(root, name)
  if (!trustedDirectory(root)) return null
  if (process.getuid) {
    const file = lstatSync(path)
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o022) !== 0) return null
  }
  return readContainedBytesSync(path, root, maxBytes)
}

/** Read the desktop's local preference at session admission, without a restart. */
export function readDefaultPermissionMode(directory = configDir()) {
  try {
    const root = realpathSync(directory)
    const bytes = readPermissionFile(root, 'session-defaults.json', 1024)
    const mode = bytes && JSON.parse(bytes).defaultPermissionMode
    if (ALLOWED_PERMISSION_MODE_IDS.has(mode)) return mode
  } catch {
    // Missing, unreadable or malformed preferences select the safe default.
  }
  return 'approve'
}

function conversationModeName(source, conversationId) {
  if (typeof source !== 'string' || !TRANSCRIPT_SOURCE.test(source) ||
      typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId)) return null
  return `${source}-${conversationId.toLowerCase()}.mode`
}

/** Persist a mode per provider conversation independently of transcript retention. */
export class ConversationPermissionModes {
  constructor(configRoot) {
    this.configRoot = configRoot
  }

  read(source, conversationId) {
    const name = conversationModeName(source, conversationId)
    if (!name) return undefined
    try {
      const root = realpathSync(this.configRoot)
      if (!trustedDirectory(root)) return 'approve'
      const directory = join(root, 'conversation-permissions')
      const folder = lstatSync(directory, { throwIfNoEntry: false })
      if (!folder) return undefined
      if (!folder.isDirectory() || !trustedDirectory(directory)) return 'approve'
      if (!lstatSync(join(directory, name), { throwIfNoEntry: false })) return undefined
      const mode = readPermissionFile(directory, name, 16)?.toString('utf8')
      return ALLOWED_PERMISSION_MODE_IDS.has(mode) ? mode : 'approve'
    } catch {
      // Only a confirmed absence inherits the global default or archive value.
      return 'approve'
    }
  }

  save(source, conversationId, mode, { ifMissing = false } = {}) {
    const name = conversationModeName(source, conversationId)
    if (!name || !ALLOWED_PERMISSION_MODE_IDS.has(mode)) return false
    const root = realpathSync(this.configRoot)
    if (!trustedDirectory(root)) return false
    const directory = join(root, 'conversation-permissions')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    // Do not write through a symlink. All mutations happen in this daemon's
    // event loop, and each replacement uses its own atomic temporary file.
    if (!lstatSync(directory).isDirectory() || !trustedDirectory(directory)) return false
    if (ifMissing && this.read(source, conversationId) !== undefined) return false
    writeFileRestricted(join(directory, name), mode, { durable: true, tmpSuffix: `.${randomUUID()}.tmp` })
    return true
  }
}
