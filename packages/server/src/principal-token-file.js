/** Watch sign-in files. All operations are synchronous in the sole daemon writer. */
import { constants, lstatSync, statSync, realpathSync, mkdirSync, openSync, closeSync, writeSync, fsyncSync, linkSync, unlinkSync, fchmodSync, fstatSync, readdirSync } from 'node:fs'
import { randomBytes, createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { configDir as activeConfigDir } from './config-dir.js'
import { readTrustedSecretFile } from './trusted-file-read.js'
import { PRINCIPAL_TOKEN_PREFIX } from './principal-token.js'
import { PRINCIPAL_LABEL_PATTERN } from './principal-label.js'
import { validatePrincipalDisplay } from './principal-display.js'

function refusal(code, message) { return Object.assign(new Error(message), { code }) }
function sameIdentity(a, b) {
  return a.ino !== 0n && b.ino !== 0n && a.dev === b.dev && a.ino === b.ino
}

function folderIdentity(path) {
  const stat = statSync(path, { bigint: true })
  if (!stat.isDirectory() || !stat.ino) throw refusal('FOLDER_MISSING', 'A folder identity cannot be read.')
  return stat
}

function ancestorHasIdentity(path, identity) {
  const paths = [path]
  // macOS firmlinks expose the Data volume through two directory ancestries.
  // Walk its physical spelling only after proving it names the same folder.
  if (process.platform === 'darwin' && !path.startsWith('/System/Volumes/Data/')) {
    const physical = `/System/Volumes/Data${path}`
    try {
      if (sameIdentity(folderIdentity(path), folderIdentity(physical))) paths.push(physical)
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error }
  }
  for (let current of paths) {
    for (;;) {
      if (sameIdentity(folderIdentity(current), identity)) return true
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return false
}

/** A canonical folder list for both confirmation and server admission. Never reflects input in errors. */
export function validatePrincipalFolders(roots, { configDir = activeConfigDir(), homeDir = homedir(), requireCanonical = false } = {}) {
  if (!Array.isArray(roots) || roots.length > 64) throw refusal('BAD_FOLDERS', 'Name at most 64 folders.')
  validatePrincipalDisplay(configDir)
  let canonicalConfig
  try { canonicalConfig = realpathSync.native(configDir) } catch { throw refusal('CONFIG_FOLDER_MISSING', 'The Chroxy configuration folder is missing or cannot be read.') }
  validatePrincipalDisplay(canonicalConfig)
  if (!roots.length) return []
  let home, config, configIdentity
  try {
    home = realpathSync.native(homeDir)
    config = canonicalConfig
    configIdentity = folderIdentity(config)
  } catch { throw refusal('FOLDER_MISSING', 'The home or Chroxy folder identity cannot be read.') }
  return [...new Set(roots.map((root) => {
    if (typeof root !== 'string' || !root || root.length > 1024) throw refusal('BAD_FOLDER', 'A folder path is invalid.')
    validatePrincipalDisplay(root)
    let path
    try {
      path = realpathSync.native(root)
      validatePrincipalDisplay(path)
      if (requireCanonical && path !== root) throw refusal('FOLDER_CHANGED', 'A folder changed while you were confirming. Nothing was created. Run the command again.')
      if (!statSync(path).isDirectory()) throw refusal('FOLDER_NOT_DIRECTORY', 'A named path is not a folder.')
      const identity = folderIdentity(path)
      if (path === dirname(path) || ancestorHasIdentity(home, identity)) throw refusal('FOLDER_TOO_BROAD', 'The root, home folder and parents of home cannot be granted.')
      if (ancestorHasIdentity(config, identity) || ancestorHasIdentity(path, configIdentity)) throw refusal('FOLDER_CONFIG', 'Chroxy’s own folder, its contents and folders containing it cannot be granted.')
    } catch (e) {
      if (['FOLDER_NOT_DIRECTORY', 'FOLDER_TOO_BROAD', 'FOLDER_CONFIG', 'FOLDER_CHANGED', 'INVALID_DISPLAY_CHARACTERS'].includes(e.code)) throw e
      throw refusal('FOLDER_MISSING', 'A named folder is missing or cannot be read.')
    }
    return path
  }))]
}

/** Exact generated file format; O_NOFOLLOW, regular file, exact 0600, current uid. */
export function readPrincipalTokenFile(path) {
  let read
  try { read = readTrustedSecretFile(path, { mode: 0o600, checkOwner: true, maxSize: 128, includeIdentity: true }) } catch {
    return { ok: false, code: 'TOKEN_FILE_UNREADABLE', message: 'The token file cannot be read safely.' }
  }
  if (read.status === 'absent') return { ok: false, code: 'TOKEN_FILE_MISSING', message: 'The token file is missing.' }
  if (read.status !== 'ok') return { ok: false, code: read.code === 'EMODE' ? 'TOKEN_FILE_PERMISSIONS' : 'TOKEN_FILE_UNSAFE', message: read.code === 'EMODE' ? 'The token file must be owner-only (mode 0600); others must not be able to read it.' : 'The token file must be a regular file owned by this user, without a link.' }
  const token = read.content.endsWith('\n') ? read.content.slice(0, -1) : read.content
  const suffix = token.slice(PRINCIPAL_TOKEN_PREFIX.length)
  if (!token.startsWith(PRINCIPAL_TOKEN_PREFIX) || !/^[A-Za-z0-9_-]{43}$/.test(suffix) || Buffer.from(suffix, 'base64url').toString('base64url') !== suffix) {
    return { ok: false, code: 'TOKEN_FILE_INVALID', message: 'This is not a Chroxy agent token file.' }
  }
  return { ok: true, token, identity: read.identity }
}

function safeDirectory(path, { create = false, privateMode = false } = {}) {
  if (create) {
    try {
      mkdirSync(path, { mode: 0o700 })
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try { fchmodSync(fd, 0o700) } finally { closeSync(fd) }
    } catch (e) { if (e.code !== 'EEXIST') throw e }
  }
  const s = lstatSync(path)
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (privateMode && (s.mode & 0o777) !== 0o700) || (s.mode & 0o022)) {
    throw refusal('TOKEN_DIRECTORY_UNSAFE', 'The sign-in folder must be owned by this user, without links or shared write access; agents must have mode 0700.')
  }
}

/** Reject linked ancestors below the resolved config root and refuse unsafe directories. */
function tokenDirectory(configDir, create) {
  if (process.platform === 'win32') throw refusal('WINDOWS_UNSUPPORTED', 'Agent sign-in creation is not supported on Windows.')
  const root = realpathSync.native(configDir)
  safeDirectory(root)
  const directory = join(root, 'agents')
  if (create) safeDirectory(directory, { create: true, privateMode: true })
  else safeDirectory(directory, { privateMode: true })
  return directory
}

export function principalTokenFilePath(configDir, label) {
  if (typeof label !== 'string' || !PRINCIPAL_LABEL_PATTERN.test(label)) throw refusal('BAD_LABEL', 'The sign-in label is invalid.')
  return join(realpathSync.native(configDir), 'agents', `${label}.token`)
}

/** Check the path against the opened file's identity immediately before unlinking. */
function removeReadFile(path, identity) {
  const current = lstatSync(path, { bigint: true })
  if (!current.isFile() || !sameIdentity(current, identity)) throw refusal('TOKEN_FILE_CHANGED', 'The token file changed.')
  unlinkSync(path)
}

/** Remove only this writer's old temporary regular files in the private agents folder. */
export function cleanupPrincipalTokenTemps(configDir, now = Date.now()) {
  let directory, names
  try { directory = tokenDirectory(configDir, false); names = readdirSync(directory) } catch { return }
  for (const name of names) {
    if (!/^[a-z0-9_-]{1,32}\.token\.[1-9][0-9]*\.[a-f0-9]{24}\.tmp$/.test(name)) continue
    const path = join(directory, name)
    try {
      const stat = lstatSync(path, { bigint: true })
      if (stat.isFile() && stat.uid === BigInt(process.getuid()) && Number(stat.mtimeMs) < now - 600_000) removeReadFile(path, stat)
    } catch { /* Leave files whose identity cannot be verified. */ }
  }
}

/** Validate an incumbent before the activity attempt and again before publication. */
export function inspectPrincipalTokenTarget(configDir, label, store) {
  const path = principalTokenFilePath(configDir, label)
  tokenDirectory(configDir, true)
  const read = readPrincipalTokenFile(path)
  if (read.ok && store.reservesToken(read.token)) throw refusal('TOKEN_FILE_IN_USE', 'The token file belongs to a live sign-in.')
  if (!read.ok && read.code !== 'TOKEN_FILE_MISSING') throw refusal(read.code, read.message)
  return path
}

export function writePrincipalTokenFile(configDir, label, token, store, { sync = fsyncSync, link = linkSync, open = openSync } = {}) {
  const path = inspectPrincipalTokenTarget(configDir, label, store)
  const temp = `${path}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`
  let fd
  let identity
  let published = false
  try {
    fd = open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    identity = fstatSync(fd, { bigint: true })
    fchmodSync(fd, 0o600)
    if ((fstatSync(fd).mode & 0o777) !== 0o600) throw new Error('mode')
    const bytes = Buffer.from(`${token}\n`)
    let offset = 0
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset)
    sync(fd)
    closeSync(fd)
    fd = undefined
    inspectPrincipalTokenTarget(configDir, label, store)
    const incumbent = readPrincipalTokenFile(path)
    if (incumbent.ok) removeReadFile(path, incumbent.identity)
    else if (incumbent.code !== 'TOKEN_FILE_MISSING') throw new Error('target')
    link(temp, path)
    published = true
    removeReadFile(temp, identity)
    const dirFd = openSync(dirname(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try { sync(dirFd) } finally { closeSync(dirFd) }
    return path
  } catch {
    if (published) removePrincipalTokenFile(configDir, { label, tokenHash: createHash('sha256').update(token).digest('hex') })
    throw refusal('TOKEN_FILE_WRITE_FAILED', 'The agent token file could not be written durably.')
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* closed */ } }
    if (identity) { try { removeReadFile(temp, identity) } catch { /* absent or changed */ } }
  }
}

/** Return removed, absent (no matching file), or failed; never follow links. */
export function removePrincipalTokenFile(configDir, entry) {
  let removed = false
  try {
    tokenDirectory(configDir, false)
    const path = principalTokenFilePath(configDir, entry.label)
    const read = readPrincipalTokenFile(path)
    if (!read.ok && read.code === 'TOKEN_FILE_MISSING') return 'absent'
    if (!read.ok) return 'failed'
    if (createHash('sha256').update(read.token).digest('hex') !== entry.tokenHash) return 'absent'
    removeReadFile(path, read.identity)
    removed = true
    const fd = openSync(dirname(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try { fsyncSync(fd) } finally { closeSync(fd) }
    return 'removed'
  } catch (error) {
    if (removed) return 'removed'
    return error.code === 'ENOENT' ? 'absent' : 'failed'
  }
}
