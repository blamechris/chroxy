import { openSync, writeFileSync, fsyncSync, closeSync, renameSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// Probe only; the keeper lifecycle will be added separately.
async function probe(args) {
  const report = {
    ok: false, probe: 1, code: 'unexpected', node: process.version,
    execPath: process.execPath, sqliteVersion: null, journalMode: null,
    lockingMode: null, detail: '',
  }
  const fail = (exitCode, code, error) => {
    Object.assign(report, { code, detail: error?.message || String(error) })
    return { report, exitCode }
  }
  if (args.length !== 3 || args[0] !== '--probe' || args[1] !== '--dir' || !isAbsolute(args[2])) {
    return fail(2, 'usage', 'Usage: state-keeper.js --probe --dir <absolute directory>')
  }
  let DatabaseSync
  try {
    const sqlite = await import('node:sqlite')
    DatabaseSync = sqlite.DatabaseSync
  } catch (error) {
    return fail(3, 'sqlite-unavailable', error)
  }
  let first, second
  try {
    try {
      first = new DatabaseSync(join(args[2], 'probe.lock'))
    } catch (error) {
      return fail(5, 'write-failed', error)
    }
    try {
      report.sqliteVersion = first.prepare('SELECT sqlite_version() AS version').get().version
      first.exec('PRAGMA busy_timeout=0')
      report.lockingMode = first.prepare('PRAGMA locking_mode=EXCLUSIVE').get().locking_mode
      report.journalMode = first.prepare('PRAGMA journal_mode=DELETE').get().journal_mode
      if (report.journalMode !== 'delete' || report.lockingMode !== 'exclusive') {
        throw new Error('SQLite did not select delete journal and exclusive locking')
      }
      first.exec('BEGIN EXCLUSIVE')
      second = new DatabaseSync(join(args[2], 'probe.lock'))
      second.exec('PRAGMA busy_timeout=0')
      let busy = false
      try {
        second.exec('BEGIN EXCLUSIVE')
      } catch (error) {
        if (error.errcode !== 5 && !/\b(?:busy|locked)\b/i.test(error.message)) throw error
        busy = true
      }
      if (!busy) throw new Error('A second connection acquired the exclusive lock')
    } catch (error) {
      return fail(4, 'lock-failed', error)
    }
    try {
      const content = JSON.stringify({ probe: 1 }) + '\n'
      const temporary = join(args[2], 'probe.tmp')
      const destination = join(args[2], 'probe.json')
      const fd = openSync(temporary, 'wx', 0o600)
      try {
        writeFileSync(fd, content)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(temporary, destination)
      if (readFileSync(destination, 'utf8') !== content) throw new Error('Test file did not round-trip')
    } catch (error) {
      return fail(5, 'write-failed', error)
    }
    Object.assign(report, { ok: true, code: 'ok' })
    return { report, exitCode: 0 }
  } catch (error) {
    return fail(1, 'unexpected', error)
  } finally {
    try { second?.close() } catch {}
    try { first?.close() } catch {}
  }
}

const { report, exitCode } = await probe(process.argv.slice(2))
process.stdout.write('\n' + JSON.stringify(report) + '\n')
process.exitCode = exitCode
