import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs, { appendFileSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { Command } from 'commander'
import * as agentCommand from '../src/cli/agent-cmd.js'
import { createPrincipalAuditor } from '../src/principal-audit.js'
import { initFileLogging, closeFileLogging, setConsoleQuiet } from '../src/logger.js'
import { tempPrincipalDir } from './helpers/principal-store-fixture.js'

const cleanups = []
afterEach(() => {
  closeFileLogging()
  setConsoleQuiet(false)
  mock.restoreAll()
  syncBuiltinESMExports()
  while (cleanups.length) cleanups.pop()()
})

function fixture() {
  const d = tempPrincipalDir()
  cleanups.push(d.cleanup)
  const logDir = join(d.dir, 'logs')
  mkdirSync(logDir)
  const out = []
  const err = []
  return {
    logDir, path: join(logDir, 'chroxy-audit.log'), out, err,
    deps: { readConfig: () => ({}), logDir, out: (line) => out.push(line), err: (line) => err.push(line), connect: () => { throw new Error('log does not contact the daemon') } },
  }
}

function line(n, label = 'supervisor', fields = {}) {
  return `2027-01-01T00:00:00.000Z [AUDIT] [agent-audit] outcome ${JSON.stringify({ ts: '2027-01-01T00:00:00.000Z', principalId: `p-${n}`, label, action: 'read', sessionId: 's', result: 'read', count: n, ...fields })}\n`
}

function rotationFixture() {
  const f = fixture()
  const rotatedPath = (n) => join(f.logDir, `chroxy-audit.${n}.log`)
  for (let n = 4; n >= 1; n--) writeFileSync(rotatedPath(n), line(5 - n))
  writeFileSync(f.path, line(5))
  const rotate = () => {
    rmSync(rotatedPath(4))
    for (let n = 3; n >= 1; n--) renameSync(rotatedPath(n), rotatedPath(n + 1))
    renameSync(f.path, rotatedPath(1))
    writeFileSync(f.path, line(6))
  }
  return { ...f, rotatedPath, rotate }
}

describe('chroxy agent log', () => {
  it('refuses a FIFO promptly in a bounded child process', { skip: process.platform === 'win32' }, () => {
    const f = fixture()
    execFileSync('mkfifo', [f.path], { timeout: 2000 })
    const script = `
      import { readPrincipalAuditLog } from './src/principal-audit-reader.js'
      try {
        await readPrincipalAuditLog({ logDir: process.argv.at(-1) })
        process.exitCode = 1
      } catch (error) {
        if (error.message !== 'Audit log is not a regular file') throw error
        console.log('refused FIFO')
      }
    `
    const result = spawnSync(process.execPath, ['--import', './tests/_setup.mjs', '--input-type=module', '-e', script, f.logDir], {
      encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
    })
    assert.notEqual(result.error?.code, 'ETIMEDOUT', 'FIFO reader must refuse the file within three seconds')
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), 'refused FIFO')
  })

  it('explains label-only transitions once on stderr when an id matched, with JSON stdout still an array', async () => {
    const f = fixture()
    writeFileSync(f.path, line(1, 'reused') + line(2, 'reused')
      + line(3, 'reused', { principalId: undefined, action: 'disable' })
      + line(4, 'reused', { principalId: undefined, action: 'enable' }))
    const notice = 'Disable and enable by label are listed under the label.'
    for (const json of [false, true]) {
      f.out.length = 0
      f.err.length = 0
      const result = await agentCommand.runAgentLog('p-1', { json }, f.deps)
      assert.equal(result.ok, true)
      assert.deepEqual(f.err, [notice])
      assert.deepEqual(result.records.map(record => record.count), [1])
      if (json) assert.deepEqual(JSON.parse(f.out.join('\n')), result.records)
    }
    for (const selector of ['reused', 'unknown', undefined]) {
      f.err.length = 0
      const result = await agentCommand.runAgentLog(selector, {}, f.deps)
      assert.equal(result.ok, true)
      assert.deepEqual(f.err, [])
      if (selector === 'reused') assert.deepEqual(result.records.map(record => record.count), [1, 2, 3, 4])
    }
  })

  it('reads the existing audit writer offline, filters by label and prints readable lines', async () => {
    const f = fixture()
    initFileLogging({ logDir: f.logDir })
    setConsoleQuiet(true)
    const auditor = createPrincipalAuditor()
    try {
      auditor.outcome({ principalId: 'one', label: 'supervisor' }, { action: 'sign_in' }, 'accepted')
      auditor.outcome({ principalId: 'two', label: 'other' }, { action: 'sign_in' }, 'accepted')
    } finally { auditor.close(); closeFileLogging() }
    const r = await agentCommand.runAgentLog('supervisor', {}, f.deps)
    assert.equal(r.ok, true)
    assert.equal(r.records.length, 1)
    assert.equal(r.records[0].label, 'supervisor')
    assert.ok(f.out[0].includes('sign_in') && f.out[0].includes('accepted') && f.out[0].includes('supervisor'))
    assert.deepEqual(f.err, [])
  })

  it('reads sparse rotations oldest first, with the default 50 and a custom limit in JSON', async () => {
    const f = fixture()
    writeFileSync(join(f.logDir, 'chroxy-audit.4.log'), line(0))
    writeFileSync(join(f.logDir, 'chroxy-audit.2.log'), Array.from({ length: 35 }, (_, n) => line(n + 1)).join(''))
    writeFileSync(f.path, Array.from({ length: 35 }, (_, n) => line(n + 36)).join(''))
    let r = await agentCommand.runAgentLog(undefined, { json: true }, f.deps)
    assert.equal(r.ok, true)
    assert.deepEqual(JSON.parse(f.out.pop()).map((v) => v.count), Array.from({ length: 50 }, (_, n) => n + 21))
    r = await agentCommand.runAgentLog(undefined, { limit: '3', json: true }, f.deps)
    assert.equal(r.ok, true)
    assert.deepEqual(JSON.parse(f.out.pop()).map((v) => v.count), [68, 69, 70])
  })

  it('keeps a captured rotation readable while the daemon rotates during scanning', async () => {
    const f = rotationFixture()
    const originalOpen = fs.promises.open
    let rotated = false
    mock.method(fs.promises, 'open', async (...args) => {
      const file = await originalOpen(...args)
      if (args[0] === f.rotatedPath(4) && !rotated) {
        const originalRead = file.read.bind(file)
        mock.method(file, 'read', async (...readArgs) => {
          if (!rotated) { rotated = true; f.rotate() }
          return originalRead(...readArgs)
        })
      }
      return file
    })
    syncBuiltinESMExports()
    const r = await agentCommand.runAgentLog(undefined, { json: true }, f.deps)
    assert.equal(rotated, true)
    assert.equal(r.ok, true)
    assert.deepEqual(r.records.map((v) => v.count), [1, 2, 3, 4, 5])
  })

  it('retries a rotation that occurs while file handles are captured', async () => {
    const f = rotationFixture()
    const originalOpen = fs.promises.open
    let rotated = false
    mock.method(fs.promises, 'open', async (...args) => {
      if (args[0] === f.rotatedPath(3) && !rotated) { rotated = true; f.rotate() }
      return originalOpen(...args)
    })
    syncBuiltinESMExports()
    const r = await agentCommand.runAgentLog(undefined, { json: true }, f.deps)
    assert.equal(rotated, true)
    assert.equal(r.ok, true)
    assert.deepEqual(r.records.map((v) => v.count), [2, 3, 4, 5, 6])
  })

  it('bounds repeated rotation retries and closes every captured handle on refusal', async () => {
    const f = rotationFixture()
    const originalOpen = fs.promises.open
    let rotations = 0
    let opened = 0
    let closed = 0
    mock.method(fs.promises, 'open', async (...args) => {
      if (args[0] === f.rotatedPath(3)) { rotations++; f.rotate() }
      const file = await originalOpen(...args)
      opened++
      const close = file.close.bind(file)
      mock.method(file, 'close', async () => { closed++; return close() })
      return file
    })
    syncBuiltinESMExports()
    const r = await agentCommand.runAgentLog(undefined, { json: true }, f.deps)
    assert.equal(r.ok, false)
    assert.equal(rotations, 3)
    assert.equal(closed, opened)
    assert.ok(f.err[0].includes('changed during capture'))
  })

  it('reads the audit writer overflow counter without a result field', async () => {
    const f = fixture()
    initFileLogging({ logDir: f.logDir })
    setConsoleQuiet(true)
    const auditor = createPrincipalAuditor()
    try {
      for (let n = 0; n < 257; n++) auditor.rejected({ principalId: `p-${n}`, label: 'supervisor' }, { action: 'sign_in' }, 'expired')
    } finally { auditor.close(); closeFileLogging() }
    const r = await agentCommand.runAgentLog(undefined, { json: true, limit: 1000 }, f.deps)
    assert.equal(r.ok, true)
    assert.equal(r.skippedLines, 0)
    const overflow = r.records.filter((v) => v.action === 'refusal_overflow')
    assert.equal(overflow.length, 1)
    assert.equal(overflow[0].count, 1)
  })

  it('handles JSON-mode logger records, unrelated audit components and damaged lines', async () => {
    const f = fixture()
    writeFileSync(f.path, line(1)
      + 'partial record\n'
      + '2027-01-01T00:00:00.000Z [AUDIT] [agent-audit] outcome {broken}\n'
      + '2027-01-01T00:00:00.000Z [AUDIT] [other] record\n'
      + JSON.stringify({ ts: '2027-01-01T00:00:00.000Z', level: 'audit', component: 'agent-audit', msg: 'outcome ' + JSON.stringify({ action: 'sign_in', result: 'accepted', label: 'supervisor' }) }) + '\n'
      + '2027-01-01T00:00:00.000Z [AUDIT] [agent-audit] outcome []\n'
      + line(2).trimEnd())
    const r = await agentCommand.runAgentLog(undefined, { json: true }, f.deps)
    assert.equal(r.ok, true)
    assert.equal(r.skippedLines, 3)
    assert.equal(JSON.parse(f.out[0]).length, 3)
    assert.deepEqual(f.err, ['Skipped 3 unreadable audit lines.'])
  })

  it('strips terminal controls from every returned field and excludes unknown fields', async () => {
    const f = fixture()
    writeFileSync(f.path, line(1, 'super\x1b[31mvisor\x1b[0m', { sessionId: 'a\r\nb\u0085c', reason: '\x1b]0;title\x07why\u202e', text: 'body', token: 'credential' }))
    const r = await agentCommand.runAgentLog(undefined, { json: true }, f.deps)
    const [record] = JSON.parse(f.out[0])
    assert.equal(r.ok, true)
    assert.equal(record.label, 'supervisor')
    assert.equal(record.sessionId, 'abc')
    assert.equal(record.reason, 'why')
    assert.equal(Object.hasOwn(record, 'text'), false)
    assert.equal(Object.hasOwn(record, 'token'), false)
    assert.equal(/[\p{Cc}\p{Cf}]/u.test(JSON.stringify(record)), false)
  })

  it('bounds a large log and an oversized line, keeping the newest matching records', async () => {
    const f = fixture()
    writeFileSync(f.path, '')
    for (let batch = 0; batch < 100; batch++) appendFileSync(f.path, Array.from({ length: 100 }, (_, n) => line(batch * 100 + n)).join(''))
    appendFileSync(f.path, line(10000, 'supervisor', { padding: 'x'.repeat(2 * 1024 * 1024) }) + line(10001))
    const before = readFileSync(f.path).length
    const r = await agentCommand.runAgentLog('supervisor', { limit: 2, json: true }, f.deps)
    assert.equal(r.ok, true)
    assert.deepEqual(r.records.map((v) => v.count), [9999, 10001])
    assert.equal(r.skippedLines, 1)
    assert.equal(readFileSync(f.path).length, before, 'reading leaves the log unchanged')
  })

  it('unknown labels and absent logs print no records and succeed', async () => {
    const f = fixture()
    let r = await agentCommand.runAgentLog('missing', {}, f.deps)
    assert.equal(r.ok, true)
    assert.equal(f.out.pop(), `No log file yet in ${f.logDir}.`)
    writeFileSync(f.path, line(1))
    r = await agentCommand.runAgentLog('missing', {}, f.deps)
    assert.equal(r.ok, true)
    assert.equal(f.out.pop(), `No records for \"missing\" in ${f.logDir}.`)
    assert.deepEqual(f.err, [])
  })

  it('the real command honors the config directory, label, limit and JSON options offline', () => {
    const f = fixture()
    writeFileSync(f.path, line(1) + line(2) + line(3, 'other'))
    const output = execFileSync(process.execPath, [
      '--import', './tests/_setup.mjs', 'src/cli.js', 'agent', 'log', 'supervisor', '--limit', '1', '--json',
    ], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, CHROXY_CONFIG_DIR: join(f.logDir, '..') } })
    assert.deepEqual(JSON.parse(output).map((r) => r.count), [2])
    const plain = execFileSync(process.execPath, [
      '--import', './tests/_setup.mjs', 'src/cli.js', 'agent', 'log', 'missing',
    ], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, CHROXY_CONFIG_DIR: join(f.logDir, '..') } })
    assert.equal(plain.trim(), `No records for \"missing\" in ${f.logDir}.`)
  })

  it('reports an unreadable log as a failure without connecting', async () => {
    const f = fixture()
    mkdirSync(f.path)
    const r = await agentCommand.runAgentLog(undefined, {}, f.deps)
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'unavailable')
    assert.ok(f.err[0].includes('Could not read agent audit log:'))
  })


  it('names all four empty-result cases and preserves JSON arrays', async () => {
    const f = fixture()
    assert.equal((await agentCommand.runAgentLog(undefined, {}, f.deps)).ok, true)
    assert.equal(f.out.pop(), `No log file yet in ${f.logDir}.`)
    writeFileSync(f.path, '')
    assert.equal((await agentCommand.runAgentLog(undefined, {}, f.deps)).ok, true)
    assert.equal(f.out.pop(), `No records at all in ${f.logDir}.`)
    await agentCommand.runAgentLog('missing', { json: true }, f.deps)
    assert.equal(f.out.pop(), '[]')
    assert.equal(f.err.pop(), `No records for "missing" in ${f.logDir}.`)
    const previous = process.env.CHROXY_NO_FILE_LOGGING
    process.env.CHROXY_NO_FILE_LOGGING = '1'
    try {
      assert.equal((await agentCommand.runAgentLog(undefined, {}, f.deps)).ok, true)
      assert.equal(f.out.pop(), `File logging is off; log folder: ${f.logDir}.`)
    } finally {
      if (previous === undefined) delete process.env.CHROXY_NO_FILE_LOGGING
      else process.env.CHROXY_NO_FILE_LOGGING = previous
    }
  })

  it('filters by id or reused label and includes every-agent transitions and overflow', async () => {
    const f = fixture()
    const all = (action) => line(0, undefined, { principalId: undefined, label: undefined, action, result: action === 'refusal_overflow' ? undefined : 'enabled' })
    writeFileSync(f.path, line(1, 'reused', { action: 'sign_in' }) + line(2, 'reused', { action: 'sign_in' })
      + line(3, 'other') + all('disable') + all('enable') + all('refusal_overflow'))
    let r = await agentCommand.runAgentLog('p-1', {}, f.deps)
    assert.equal(r.records.length, 4)
    assert.deepEqual(r.records.slice(1).map((record) => record.label), Array(3).fill('(all agents)'))
    assert.equal(f.out.filter((text) => text.includes('"(all agents)"')).length, 3)
    f.out.length = 0
    r = await agentCommand.runAgentLog('reused', {}, f.deps)
    assert.equal(r.records.length, 5)
    assert.ok(f.out[0].includes('id=p-1') || f.out[0].includes('principalId=p-1'))
    assert.ok(f.out[1].includes('principalId=p-2'))
    r = await agentCommand.runAgentLog('other', { json: true }, f.deps)
    assert.equal(r.records.length, 4)
  })

  it('quotes ambiguous plain values, parses Unicode separators and clips fields to 256 characters', async () => {
    const f = fixture()
    const reason = 'a reason with "quotes"=value'
    writeFileSync(f.path, line(1, 'two words', { ts: 'a timestamp=value', reason, sessionId: 'a=b', requestId: 'say"hi', action: 'read\u2028more\u2029', sha256: 'x'.repeat(256) + 'cut' }))
    const r = await agentCommand.runAgentLog(undefined, {}, f.deps)
    assert.equal(r.ok, true)
    assert.equal(r.skippedLines, 0)
    assert.equal(r.records[0].action, 'readmore')
    assert.equal(r.records[0].sha256, 'x'.repeat(256))
    assert.ok(f.out[0].startsWith('"a timestamp=value" '))
    assert.ok(f.out[0].includes('"two words"'))
    assert.ok(f.out[0].includes(`reason=${JSON.stringify(reason)}`))
    assert.ok(f.out[0].includes('sessionId="a=b"'))
    assert.ok(f.out[0].includes(`requestId=${JSON.stringify('say"hi')}`))
    assert.equal(/[\u2028\u2029]/u.test(f.out[0]), false)
  })

  it('never reads beyond a captured file size when new records arrive during scanning', async () => {
    const f = fixture()
    writeFileSync(f.path, line(1))
    const capturedSize = Buffer.byteLength(line(1))
    const originalOpen = fs.promises.open
    let appended = false
    const reads = []
    mock.method(fs.promises, 'open', async (...args) => {
      const file = await originalOpen(...args)
      if (args[0] === f.path) {
        const read = file.read.bind(file)
        mock.method(file, 'read', async (buffer, offset, length, position) => {
          reads.push({ length, position })
          if (!appended) { appended = true; appendFileSync(f.path, line(2)) }
          return read(buffer, offset, length, position)
        })
      }
      return file
    })
    syncBuiltinESMExports()
    const r = await agentCommand.runAgentLog(undefined, { json: true }, f.deps)
    assert.equal(appended, true)
    assert.deepEqual(r.records.map((record) => record.count), [1])
    assert.ok(reads.length > 0)
    assert.ok(reads.every(({ length, position }) => length <= 64 * 1024 && position + length <= capturedSize))
  })

  it('the offline command shares daemon config and environment log-folder precedence', () => {
    const f = fixture()
    const configDir = join(f.logDir, '..')
    const custom = join(configDir, 'custom')
    mkdirSync(custom)
    writeFileSync(join(custom, 'chroxy-audit.log'), line(7))
    writeFileSync(f.path, line(8))
    const run = () => JSON.parse(execFileSync(process.execPath, [
      '--import', './tests/_setup.mjs', 'src/cli.js', 'agent', 'log', '--json',
    ], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, CHROXY_CONFIG_DIR: configDir, CHROXY_LOG_DIR: custom } }))
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ logLevel: 'info' }))
    assert.deepEqual(run().map((record) => record.count), [7], 'environment selects the alternate daemon log folder when default config has no logDir')
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ logDir: f.logDir }))
    assert.deepEqual(run().map((record) => record.count), [8], 'config beats environment')
  })

  it('documents reused labels, ids and every-agent records', () => {
    const docs = readFileSync(new URL('../../../docs/security/agent-principals.md', import.meta.url), 'utf8')
    assert.ok(docs.includes('Disable and enable by label are listed under the label.'))
    assert.ok(docs.includes('The command reads the default `config.json`'))
    assert.ok(docs.includes('when the default config has no `logDir`'))
    assert.ok(docs.includes('A reused label selects both sign-ins; each line includes its principal id.'))
    assert.ok(docs.includes('config `logDir`, then `CHROXY_LOG_DIR`, then `<config dir>/logs`'))
  })

  it('validates the limit before reading and registers the real CLI options', async () => {
    const f = fixture()
    for (const limit of ['0', '-1', '2.2', '1x', '1001', Infinity]) {
      assert.equal((await agentCommand.runAgentLog(undefined, { limit }, f.deps)).ok, false)
    }
    const program = new Command()
    program.exitOverride()
    agentCommand.registerAgentCommand(program)
    const cmd = program.commands.find((c) => c.name() === 'agent').commands.find((c) => c.name() === 'log')
    assert.ok(cmd, 'agent log is registered')
    assert.ok(cmd.options.some((o) => o.long === '--limit'))
    assert.ok(cmd.options.some((o) => o.long === '--json'))
  })
})
