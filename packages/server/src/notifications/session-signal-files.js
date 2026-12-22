import { lstatSync, mkdirSync } from 'node:fs'
import { redactBounded } from '../redaction.js'
import { writeFileAtomic } from '../utils/small-file.js'
import { SIGNAL_LABEL } from './session-signals-config.js'

export function signalLabel(value, fallback) {
  return typeof value === 'string' && SIGNAL_LABEL.test(value) && redactBounded(value) === value
    ? value
    : fallback
}

export function privateSignalDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (!stat.isDirectory() ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))) {
    throw new Error('Signal directory must be owned by the daemon user and protected from other writers')
  }
}

// Publish the complete contents under a stable ID without replacing a receipt.
export function publishSignalFile(path, value) {
  try {
    writeFileAtomic(path, JSON.stringify(value) + '\n', { exclusive: true, flush: true })
    return true
  } catch (err) {
    if (err.code !== 'EEXIST' || !lstatSync(path).isFile()) throw err
    return false
  }
}
