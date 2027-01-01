import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const keeper = fileURLToPath(new URL('../src/state-keeper.js', import.meta.url))
const args = ['--disable-warning=ExperimentalWarning']

function run(script, extra, expected) {
  const result = spawnSync(process.execPath, [...args, script, ...extra], { encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL' })
  assert.ifError(result.error)
  assert.equal(result.status, expected, result.stderr)
  assert.equal(result.stdout.trim().split('\n').length, 1)
  const report = JSON.parse(result.stdout)
  assert.equal(report.probe, 1)
  assert.equal(report.node, process.version)
  assert.equal(report.execPath, process.execPath)
  return report
}

describe('standalone state keeper probe', () => {
  it('takes a real exclusive SQLite lock and round-trips a private file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeper-probe-'))
    try {
      const report = run(keeper, ['--probe', '--dir', dir], 0)
      assert.equal(report.ok, true)
      assert.equal(report.code, 'ok')
      assert.equal(report.journalMode, 'delete')
      assert.equal(report.lockingMode, 'exclusive')
      assert.ok(/^\d+\.\d+\.\d+$/.test(report.sqliteVersion))
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'probe.json'))), { probe: 1 })
      if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'probe.json')).mode & 0o777, 0o600)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('runs from an empty directory using built-ins only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeper-standalone-'))
    try {
      const script = join(dir, 'state-keeper.js')
      copyFileSync(keeper, script)
      assert.equal(run(script, ['--probe', '--dir', dir], 0).ok, true)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('reports unavailable SQLite with exit 3', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeper-no-sqlite-'))
    try {
      const result = spawnSync(process.execPath, [...args, '--no-experimental-sqlite', keeper, '--probe', '--dir', dir], { encoding: 'utf8', timeout: 10000 })
      assert.equal(result.status, 3, result.stderr)
      assert.equal(JSON.parse(result.stdout).code, 'sqlite-unavailable')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('rejects a missing or relative --dir with exit 2', () => {
    for (const argv of [[], ['--probe'], ['--probe', '--dir', '.'], ['--probe', '--dir', '/tmp', 'extra']]) {
      assert.equal(run(keeper, argv, 2).code, 'usage')
    }
  })

  it('reports a file-write failure with exit 5', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeper-readonly-'))
    try {
      chmodSync(dir, 0o500)
      assert.equal(run(keeper, ['--probe', '--dir', dir], 5).code, 'write-failed')
    } finally {
      chmodSync(dir, 0o700)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
