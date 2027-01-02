import fs, { writeFileSync, chmodSync, renameSync, unlinkSync, openSync, closeSync, fsyncSync, promises as fsPromises } from 'node:fs'
import { dirname } from 'node:path'

const isWindows = process.platform === 'win32'
const WIN_RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST'])
const BENIGN_FSYNC_CODES = new Set(['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR', 'EBADF', 'ENOSYS'])

export function fsyncForDurability(target, { isDir = false, _fsync = fsyncSync, strict = false, _log = console } = {}) {
  let fd
  try {
    fd = openSync(target, isDir ? 'r' : 'r+')
    _fsync(fd)
  } catch (err) {
    if (!strict && err && BENIGN_FSYNC_CODES.has(err.code)) {
      _log.warn(`durable-write: fsync of ${isDir ? 'directory' : 'file'} ${target} unsupported (${err.code}); continuing best-effort`)
      return
    }
    throw err
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* fd already invalid — nothing to reclaim */ }
    }
  }
}

export function confirmRenameDurable(
  filePath,
  { durable = false, fsync = fsyncForDurability, onWindows = isWindows, change = 'rename', _log = console } = {},
) {
  // Keep the existing Windows answer; publication durability remains unverified.
  if (!durable || onWindows) return { durabilityUnconfirmed: null }
  try {
    fsync(dirname(filePath), { isDir: true })
    return { durabilityUnconfirmed: null }
  } catch (err) {
    const durabilityUnconfirmed = err?.message || String(err)
    _log.error(
      `durable-write: the ${change} of ${filePath} IS in effect, but its directory entry could not be ` +
      `fsynced (${durabilityUnconfirmed}) — a power loss could roll that ${change} back. ` +
      `Treat its durability as unconfirmed.`,
    )
    return { durabilityUnconfirmed }
  }
}

export function writeFileRestricted(
  filePath,
  data,
  {
    tmpSuffix = '.tmp',
    durable = false,
    _isWindowsOverride,
    _stampAcl = () => { throw new Error('Windows ACL stamper is required') },
    _rename = renameSync,
    _fsync = fsyncSync,
    strict = false,
    _log = console,
    beforeChange = () => {},
    beforeCommit,
  } = {},
) {
  const onWindows = _isWindowsOverride ?? isWindows
  const tmpPath = `${filePath}${tmpSuffix}`
  beforeChange()
  if (onWindows) {
    // Apply the owner-only DACL before writing any payload bytes.
    writeFileSync(tmpPath, '')
    _stampAcl(tmpPath)
    writeFileSync(tmpPath, data)
  } else {
    writeFileSync(tmpPath, data, { mode: 0o600 })
    chmodSync(tmpPath, 0o600)
  }
  if (durable) {
    try {
      fsyncForDurability(tmpPath, { _fsync, strict, _log })
    } catch (err) {
      try {
        beforeChange()
        unlinkSync(tmpPath)
      } catch (cleanupErr) {
        if (cleanupErr && cleanupErr.code !== 'ENOENT') {
          _log.warn(`Failed to remove orphaned ${tmpPath}: ${cleanupErr.message}`)
        }
      }
      throw err
    }
  }
  beforeCommit?.()
  beforeChange()
  return commitTempFile(tmpPath, filePath, { durable, onWindows, _rename, _fsync, strict, _log, beforeChange })
}

function commitTempFile(tmpPath, filePath, { durable, onWindows, _rename, _fsync, strict, _log, beforeChange = () => {} }) {
  try {
    _rename(tmpPath, filePath)
  } catch (err) {
    if (onWindows && err && WIN_RENAME_RETRY_CODES.has(err.code)) {
      try {
        beforeChange()
        _rename(tmpPath, filePath)
        return { durabilityUnconfirmed: null }
      } catch { /* fall through to cleanup */ }
    }
    try {
      beforeChange()
      unlinkSync(tmpPath)
    } catch (cleanupErr) {
      if (cleanupErr && cleanupErr.code !== 'ENOENT') {
        _log.warn(`Failed to remove orphaned ${tmpPath}: ${cleanupErr.message}`)
      }
    }
    throw err
  }
  return confirmRenameDurable(filePath, {
    durable,
    onWindows,
    _log,
    fsync: (target, opts) => fsyncForDurability(target, { ...opts, _fsync, strict, _log }),
  })
}

export async function writeFileRestrictedAsync(
  filePath,
  data,
  {
    tmpSuffix = '.tmp',
    beforeCommit,
    _isWindowsOverride,
    _stampAcl = () => { throw new Error('Windows ACL stamper is required') },
    _rename = renameSync,
    _fs = fsPromises,
    _log = console,
  } = {},
) {
  const onWindows = _isWindowsOverride ?? isWindows
  const tmpPath = `${filePath}${tmpSuffix}`
  const discardTmp = async () => {
    try {
      await _fs.unlink(tmpPath)
    } catch (cleanupErr) {
      if (cleanupErr && cleanupErr.code !== 'ENOENT') {
        _log.warn(`Failed to remove orphaned ${tmpPath}: ${cleanupErr.message}`)
      }
    }
  }
  try {
    if (onWindows) {
      await _fs.writeFile(tmpPath, '')
      _stampAcl(tmpPath)
      await _fs.writeFile(tmpPath, data)
    } else {
      await _fs.writeFile(tmpPath, data, { mode: 0o600 })
      await _fs.chmod(tmpPath, 0o600)
    }
  } catch (err) {
    await discardTmp()
    throw err
  }
  if (beforeCommit) {
    let proceed
    try {
      proceed = beforeCommit()
    } catch (err) {
      await discardTmp()
      throw err
    }
    if (proceed === false) {
      await discardTmp()
      return { written: false }
    }
  }
  const result = commitTempFile(tmpPath, filePath, { durable: false, onWindows, _rename, _fsync: fsyncSync, strict: false, _log })
  return { written: true, durabilityUnconfirmed: result?.durabilityUnconfirmed ?? null }
}


export function rotateStateToBak(mainPath, bakPath, { onWindows = isWindows, stampAcl, log = console, beforeChange = () => {} } = {}) {
  beforeChange()
  try {
    fs.renameSync(mainPath, bakPath)
    return
  } catch (err) {
    if (!onWindows || !err || !WIN_RENAME_RETRY_CODES.has(err.code)) {
      log.warn(`Failed to rotate state file to .bak: ${err?.message || err}`)
      return
    }
    log.warn(`Rotation to .bak failed with ${err.code}; clearing stale .bak and retrying`)
  }
  let priorBak = null
  try {
    priorBak = fs.readFileSync(bakPath)
  } catch (readErr) {
    if (readErr && readErr.code !== 'ENOENT') {
      log.warn(`Failed to snapshot existing .bak before retry: ${readErr.message}`)
    }
  }
  try { beforeChange(); fs.unlinkSync(bakPath) } catch (unlinkErr) {
    if (unlinkErr && unlinkErr.code !== 'ENOENT') {
      log.warn(`Failed to clear stale .bak: ${unlinkErr.message}`)
    }
  }
  try {
    beforeChange()
    fs.renameSync(mainPath, bakPath)
  } catch (retryErr) {
    log.warn(`Retry of .bak rotation failed: ${retryErr?.message || retryErr}`)
    if (priorBak !== null) {
      try {
        writeFileRestricted(bakPath, priorBak, { _stampAcl: stampAcl, _log: log, beforeChange })
      } catch (restoreErr) {
        log.warn(`Failed to restore prior .bak after retry failure: ${restoreErr?.message || restoreErr}`)
      }
    }
  }
}

export function createStateFileWriter({ stateFilePath, onWindows = isWindows, stampAcl, log = console, asyncWriteOptions, rotate: rotateOverride, beforeChange = () => {}, beforeCommit } = {}) {
  let lastAcceptedSeq = 0
  function write({ seq, durable, bytes, async: useAsync = false }) {
    if (seq <= lastAcceptedSeq) return { seq, result: 'superseded', durabilityUnconfirmed: null }
    lastAcceptedSeq = seq
    beforeChange()
    fs.mkdirSync(dirname(stateFilePath), { recursive: true })
    const rotate = () => {
      if (fs.existsSync(stateFilePath)) {
        beforeChange()
        if (rotateOverride) rotateOverride(stateFilePath, stateFilePath + '.bak')
        else rotateStateToBak(stateFilePath, stateFilePath + '.bak', { onWindows, stampAcl, log })
      }
    }
    const published = (result) => {
      if (result?.written === false) return { seq, result: 'superseded', durabilityUnconfirmed: null }
      return { seq, result: 'published', durabilityUnconfirmed: result?.durabilityUnconfirmed ?? null }
    }
    if (useAsync && !durable) {
      return writeFileRestrictedAsync(stateFilePath, bytes, {
        tmpSuffix: `.tmp-${process.pid}-async`, _isWindowsOverride: onWindows,
        _stampAcl: stampAcl, _log: log, ...asyncWriteOptions,
        beforeCommit: () => {
          if (seq !== lastAcceptedSeq) return false
          rotate()
          return true
        },
      }).then(published)
    }
    rotate()
    return published(writeFileRestricted(stateFilePath, bytes, {
      tmpSuffix: `.tmp-${process.pid}`, durable, _isWindowsOverride: onWindows,
      _stampAcl: stampAcl, _log: log,
      beforeChange, beforeCommit,
    }))
  }
  write.synchronous = true
  return write
}
