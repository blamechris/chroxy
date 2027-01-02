import { openSync, writeFileSync, fsyncSync, closeSync, renameSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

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

// Own mode deliberately loads siblings only here: --probe also ships on its own.
async function own(args) {
  const [{ default: fs }, { createStateFileWriter, rotateStateToBak }, { stampWindowsAclStrict }, { classifyFolder }] = await Promise.all([
    import('node:fs'), import('./state-file-writer.js'), import('./windows-acl.js'), import('./state-folder-support.js'),
  ])
  const values = {}
  for (let i = 1; i < args.length; i += 2) {
    if (!['--dir', '--parent', '--mode', '--test-pause-before-publish', '--test-pause-after-rotate', '--test-pause-before-held', '--test-force-gc', '--test-metrics'].includes(args[i]) || !args[i + 1] || values[args[i]]) throw new Error('Invalid own arguments')
    values[args[i]] = args[i + 1]
  }
  const dir = values['--dir']
  const parent = Number(values['--parent'])
  const mode = values['--mode']
  if (!isAbsolute(dir || '') || !Number.isSafeInteger(parent) || parent <= 0 || !['once', 'wait'].includes(mode)) throw new Error('Invalid own arguments')
  let disconnected = !process.connected
  let stopping = false
  let lost = false
  let idleTimer, parentTimer, retryTimer
  let database, identity, writer
  let barredMain = false
  const lockPath = join(dir, 'session-state.lock')
  const mainPath = join(dir, 'session-state.json')
  const lockKey = Symbol.for('chroxy.stateLock')
  const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino
  const send = (message) => {
    if (process.connected) process.send(message, () => {})
  }
  const stop = (code = 0) => {
    if (stopping) return
    stopping = true
    clearTimeout(retryTimer)
    clearInterval(idleTimer)
    clearInterval(parentTimer)
    try { (globalThis[lockKey] || database)?.close() } catch {}
    delete globalThis[lockKey]
    process.exitCode = code
    if (process.connected) process.disconnect()
  }
  const drainAndStop = () => {
    disconnected = true
    // Let the IPC pipe deliver requests already received before releasing the lock.
    setImmediate(() => stop())
  }
  process.on('disconnect', drainAndStop)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK', ...(process.platform === 'win32' ? [] : ['SIGUSR2', 'SIGQUIT'])]) {
    try { process.on(signal, () => {}) } catch {}
  }
  process.stderr.on('error', () => {})
  const parentAlive = () => {
    if (process.platform !== 'win32') return process.ppid === parent
    try { process.kill(parent, 0); return true } catch (error) { return error.code !== 'ESRCH' }
  }
  if (disconnected || !parentAlive()) return stop()
  parentTimer = setInterval(() => { if (!parentAlive()) drainAndStop() }, 1000)
  const lose = () => {
    if (!lost) { lost = true; send({ op: 'lost', reason: 'lock-file-changed' }) }
    stop()
    throw new Error('owner-lost')
  }
  const check = () => {
    if (lost || !globalThis[lockKey]) return lose()
    let current
    try { current = fs.lstatSync(lockPath, { bigint: true }) } catch { return lose() }
    if (!current.isFile() || !sameFile(identity, current)) return lose()
  }
  // Test gates pause the synchronous writer after its temp exists. No production
  // caller passes them; each has a hard deadline and publishes a ready marker.
  const pause = (gate) => {
    if (!gate) return
    fs.writeFileSync(gate + '.ready', '')
    const deadline = performance.now() + 15000
    while (!fs.existsSync(gate)) {
      if (performance.now() >= deadline) throw new Error('Test gate deadline expired')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  const isAlive = (pid) => {
    try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' }
  }
  const sweep = () => {
    for (const name of fs.readdirSync(dir)) {
      const match = /^session-state\.json\.tmp-(\d+)(?:-async)?$/.exec(name)
      if (!match || isAlive(Number(match[1]))) continue
      check()
      try { fs.unlinkSync(join(dir, name)) } catch (error) {
        if (error.code !== 'ENOENT') console.warn(`state-keeper: stale temp removal failed (${error.code || 'UNKNOWN'})`)
      }
    }
  }
  const classifyError = (error) => {
    if ((error.errcode & 0xff) === 5) return 'contended'
    if ([15, 3850].includes(error.errcode) || error.code === 'ERR_UNKNOWN_BUILTIN_MODULE') return 'unsupported'
    return 'error'
  }
  let contended = false
  let waitingSent = false
  let lastWaiting = 0
  const sendWaiting = () => {
    waitingSent = true
    lastWaiting = performance.now()
    send({ op: 'waiting', kind: 'contended', detail: 'Data folder is in use' })
  }
  const acquire = async () => {
    if (stopping || disconnected) return stop()
    try {
      let before
      try { before = fs.lstatSync(lockPath, { bigint: true }) } catch (error) {
        if (error.code !== 'ENOENT') throw error
        try { fs.closeSync(fs.openSync(lockPath, 'wx', 0o600)) } catch (createError) { if (createError.code !== 'EEXIST') throw createError }
        before = fs.lstatSync(lockPath, { bigint: true })
      }
      if (!before.isFile() || before.size !== 0n) throw new Error('Lock file must be a regular empty file')
      const { DatabaseSync } = await import('node:sqlite')
      database = new DatabaseSync(lockPath)
      globalThis[lockKey] = database
      database.exec('PRAGMA busy_timeout=0')
      const locking = database.prepare('PRAGMA locking_mode=EXCLUSIVE').get().locking_mode
      const journal = database.prepare('PRAGMA journal_mode=MEMORY').get().journal_mode
      if (locking !== 'exclusive' || journal !== 'memory') throw new Error('SQLite lock modes were not selected')
      database.exec('BEGIN EXCLUSIVE')
      let second
      try {
        second = new DatabaseSync(lockPath)
        second.exec('PRAGMA busy_timeout=0')
        let busy = false
        try { second.exec('BEGIN EXCLUSIVE') } catch (error) {
          if ((error.errcode & 0xff) !== 5) throw error
          busy = true
        }
        if (!busy) throw new Error('Second connection acquired the lock')
      } finally { second?.close() }
      pause(values['--test-pause-before-held'])
      const after = fs.lstatSync(lockPath, { bigint: true })
      if (!after.isFile() || !sameFile(before, after)) throw new Error('Lock file changed during acquisition')
      identity = after
      // The server's start limit ends with the first waiting message. Send it when
      // the wait has left too little time for the folder check.
      if (mode === 'wait' && contended && !waitingSent && performance.now() > 3000) sendWaiting()
      const support = await classifyFolder(dir, { timeoutMs: waitingSent ? 2000 : Math.max(1, 5000 - performance.now()) })
      if (stopping || disconnected || !parentAlive()) return stop()
      sweep()
      const stampAcl = (path) => stampWindowsAclStrict(path, { env: process.env, log: console })
      writer = createStateFileWriter({
        stateFilePath: mainPath, stampAcl, beforeChange: check,
        beforeCommit: () => pause(values['--test-pause-before-publish']),
        rotate: (main, bak) => {
          check()
          if (!barredMain) rotateStateToBak(main, bak, { stampAcl, beforeChange: check })
          pause(values['--test-pause-after-rotate'])
        },
      })
      check()
      idleTimer = setInterval(() => { try { check() } catch {} }, 60000)
      database = null
      if (values['--test-force-gc']) globalThis.gc?.()
      send({ op: 'held', version: 1, ...support })
    } catch (error) {
      try { database?.close() } catch {}
      database = null
      delete globalThis[lockKey]
      if (stopping) return
      const kind = classifyError(error)
      if (kind === 'contended' && (mode === 'wait' || performance.now() < 5000)) {
        contended = true
        if (mode === 'wait' && performance.now() >= 5000 && (!waitingSent || performance.now() - lastWaiting >= 30000)) sendWaiting()
        retryTimer = setTimeout(acquire, mode === 'wait' ? 1000 : 100)
        return
      }
      send({ op: 'refused', kind, detail: error.message })
      stop({ contended: 75, unsupported: 78, error: 74 }[kind])
    }
  }
  process.on('message', (request) => {
    if (!writer || stopping) return
    try {
      if (values['--test-force-gc']) globalThis.gc?.()
      check()
      if (request?.op === 'write') {
        if (!Number.isSafeInteger(request.seq) || request.seq < 1 || !Buffer.isBuffer(request.bytes)) throw new Error('Invalid write request')
        const ack = writer({ seq: request.seq, durable: request.durable === true, bytes: request.bytes })
        if (ack.result === 'published') barredMain = false
        send({ op: 'ack', ...ack, ...(values['--test-metrics'] ? { memory: process.memoryUsage() } : {}) })
      } else if (request?.op === 'discardCorruptMain') {
        const current = fs.lstatSync(mainPath, { bigint: true, throwIfNoEntry: false })
        if (!current || !['dev', 'ino', 'size', 'mtimeNs'].every(key => String(current[key]) === request[key])) {
          send({ op: 'ack', id: request.id, result: 'superseded', durabilityUnconfirmed: null })
          return
        }
        barredMain = true
        check()
        fs.unlinkSync(mainPath)
        barredMain = false
        send({ op: 'ack', id: request.id, result: 'published', durabilityUnconfirmed: null })
      }
    } catch (error) {
      // Filesystem errors can contain payload fragments; never send them over IPC.
      if (!lost) send({ op: 'ack', ...(request.op === 'write' ? { seq: request.seq } : { id: request.id }), result: 'failed', durabilityUnconfirmed: null, error: /^[A-Z][A-Z0-9_]*$/.test(error.code) ? error.code : 'state-operation-failed' })
    }
  })
  await acquire()
}

const args = process.argv.slice(2)
if (args[0] === '--own') {
  try { await own(args) } catch {
    if (process.connected) process.send({ op: 'refused', kind: 'error', detail: 'Keeper could not initialize' }, () => process.disconnect())
    process.exitCode = 74
  }
} else {
  const { report, exitCode } = await probe(args)
  process.stdout.write('\n' + JSON.stringify(report) + '\n')
  process.exitCode = exitCode
}
