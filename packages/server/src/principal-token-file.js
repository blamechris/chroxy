/** Watch sign-in files. All operations are synchronous in the sole daemon writer. */
import { constants, lstatSync, statSync, realpathSync, mkdirSync, openSync, closeSync, writeSync, fsyncSync, renameSync, unlinkSync } from 'node:fs'
import { randomBytes, createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, relative, isAbsolute, resolve, sep } from 'node:path'
import { configDir as activeConfigDir, canonicalPath } from './config-dir.js'
import { readTrustedSecretFile } from './trusted-file-read.js'
import { PRINCIPAL_TOKEN_PREFIX } from './principal-token.js'
import { PRINCIPAL_LABEL_PATTERN } from './principal-label.js'

function refusal(code, message) { return Object.assign(new Error(message), { code }) }
function contains(parent, child) {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/** A canonical folder list for both confirmation and server admission. Never reflects input in errors. */
export function validatePrincipalFolders(roots, { configDir = activeConfigDir(), homeDir = homedir() } = {}) {
  if (!Array.isArray(roots) || roots.length > 64) throw refusal('BAD_FOLDERS', 'Name at most 64 folders.')
  const home = canonicalPath(homeDir)
  const config = canonicalPath(configDir)
  return [...new Set(roots.map((root) => {
    if (typeof root !== 'string' || !root || root.length > 1024) throw refusal('BAD_FOLDER', 'A folder path is invalid.')
    let path
    try {
      path = realpathSync(root)
      if (!statSync(path).isDirectory()) throw refusal('FOLDER_NOT_DIRECTORY', 'A named path is not a folder.')
    } catch (e) {
      if (e.code === 'FOLDER_NOT_DIRECTORY') throw e
      throw refusal('FOLDER_MISSING', 'A named folder is missing or cannot be read.')
    }
    if (path === dirname(path) || contains(path, home)) throw refusal('FOLDER_TOO_BROAD', 'The root, home folder and parents of home cannot be granted.')
    if (contains(path, config) || contains(config, path)) throw refusal('FOLDER_CONFIG', 'Chroxy’s own folder, its contents and folders containing it cannot be granted.')
    return path
  }))]
}

/** Exact generated file format; O_NOFOLLOW, regular file, exact 0600, current uid. */
export function readPrincipalTokenFile(path) {
  let read
  try { read = readTrustedSecretFile(path, { mode: 0o600, checkOwner: true, maxSize: 128 }) } catch {
    return { ok: false, code: 'TOKEN_FILE_UNREADABLE', message: 'The token file cannot be read safely.' }
  }
  if (read.status === 'absent') return { ok: false, code: 'TOKEN_FILE_MISSING', message: 'The token file is missing.' }
  if (read.status !== 'ok') return { ok: false, code: read.code === 'EMODE' ? 'TOKEN_FILE_PERMISSIONS' : 'TOKEN_FILE_UNSAFE', message: read.code === 'EMODE' ? 'The token file must be owner-only (mode 0600); others must not be able to read it.' : 'The token file must be a regular file owned by this user, without a link.' }
  const token = read.content.endsWith('\n') ? read.content.slice(0, -1) : read.content
  const suffix = token.slice(PRINCIPAL_TOKEN_PREFIX.length)
  if (!token.startsWith(PRINCIPAL_TOKEN_PREFIX) || !/^[A-Za-z0-9_-]{43}$/.test(suffix) || Buffer.from(suffix, 'base64url').toString('base64url') !== suffix) {
    return { ok: false, code: 'TOKEN_FILE_INVALID', message: 'This is not a Chroxy agent token file.' }
  }
  return { ok: true, token }
}

function safeDirectory(path, { create = false, privateMode = false } = {}) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  }
  const s = lstatSync(path)
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (privateMode && (s.mode & 0o777) !== 0o700) || (s.mode & 0o022)) {
    throw refusal('TOKEN_DIRECTORY_UNSAFE', 'The sign-in folder must be owned by this user, without links or shared write access; agents must have mode 0700.')
  }
}

/** Reject linked ancestors below the resolved config root and refuse unsafe directories. */
function tokenDirectory(configDir, create) {
  if (process.platform === 'win32') throw refusal('WINDOWS_UNSUPPORTED', 'Agent sign-in creation is not supported on Windows.')
  const root = resolve(configDir)
  safeDirectory(root)
  const directory = join(root, 'agents')
  if (create) safeDirectory(directory, { create: true, privateMode: true })
  else safeDirectory(directory, { privateMode: true })
  return directory
}

export function principalTokenFilePath(configDir, label) {
  if (typeof label !== 'string' || !PRINCIPAL_LABEL_PATTERN.test(label)) throw refusal('BAD_LABEL', 'The sign-in label is invalid.')
  return join(resolve(configDir), 'agents', `${label}.token`)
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

export function writePrincipalTokenFile(configDir, label, token, store, { sync = fsyncSync, rename = renameSync, open = openSync } = {}) {
  const path = inspectPrincipalTokenTarget(configDir, label, store)
  const temp = `${path}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`
  let fd
  let created = false
  let published = false
  try {
    fd = open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    created = true
    const bytes = Buffer.from(`${token}\n`)
    let offset = 0
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset)
    sync(fd)
    closeSync(fd)
    fd = undefined
    inspectPrincipalTokenTarget(configDir, label, store)
    rename(temp, path)
    published = true
    const dirFd = openSync(dirname(path), constants.O_RDONLY | constants.O_NOFOLLOW)
    try { sync(dirFd) } finally { closeSync(dirFd) }
    return path
  } catch {
    if (published) removePrincipalTokenFile(configDir, { label, tokenHash: createHash('sha256').update(token).digest('hex') })
    throw refusal('TOKEN_FILE_WRITE_FAILED', 'The agent token file could not be written durably.')
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* closed */ } }
    if (created) { try { unlinkSync(temp) } catch { /* absent */ } }
  }
}

/** Never follow a link, and never delete a newer sign-in's token under a reused label. */
export function removePrincipalTokenFile(configDir, entry) {
  try {
    tokenDirectory(configDir, false)
    const path = principalTokenFilePath(configDir, entry.label)
    const read = readPrincipalTokenFile(path)
    if (!read.ok || createHash('sha256').update(read.token).digest('hex') !== entry.tokenHash) return false
    unlinkSync(path)
    const fd = openSync(dirname(path), constants.O_RDONLY | constants.O_NOFOLLOW)
    try { fsyncSync(fd) } finally { closeSync(fd) }
    return true
  } catch { return false }
}
