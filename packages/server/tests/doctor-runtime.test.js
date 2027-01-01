import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { checkRuntimeSupport, checkNodeVersion } from '../src/doctor.js'
import { Command } from 'commander'
import { generateServiceWrapper } from '../src/service.js'

const cases = JSON.parse(readFileSync(new URL('./fixtures/node-range-cases.json', import.meta.url)))

const passed = ({ exe }) => ({ ok: true, probe: 1, exe, node: '22.13.0' })

describe('doctor runtime support', () => {
  it('uses the supported range in the Node.js row', () => {
    for (const { version, ok } of cases.satisfies) {
      assert.equal(checkNodeVersion(version).status, ok ? 'pass' : 'fail', version)
    }
  })
  it('probes the current executable and reports lock support', () => {
    const calls = []
    const checks = checkRuntimeSupport({
      probe: (opts) => { calls.push(opts); return passed(opts) },
      serviceState: null, serviceInstalled: false,
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].exe, process.execPath)
    assert.equal(basename(calls[0].keeper) === 'state-keeper.js', true)
    assert.equal(checks[0].name, 'Runtime lock support')
    assert.equal(checks[0].status, 'pass')
    assert.equal(checks.some(c => c.name === 'Service runtime'), false)
  })

  it('never inspects an installed service during start preflight', () => {
    const checks = checkRuntimeSupport({ probe: passed, serviceInstalled: true, serviceProbe: () => { throw new Error('service must not be read') } })
    assert.deepEqual(checks.map(c => c.name), ['Runtime lock support'])
  })

  it('reports a failed lock probe with its reason', () => {
    const checks = checkRuntimeSupport({
      probe: ({ exe }) => ({ ok: false, code: 'lock-failed', exe, detail: 'busy proof failed' }),
      serviceState: null, serviceInstalled: false,
    })
    assert.equal(checks[0].status, 'fail')
    assert.ok(checks[0].message.includes('exclusive SQLite lock'))
  })

  it('probes the installed wrapper target rather than its recorded executable', { skip: process.platform === 'win32' }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-runtime-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const wrapperPath = join(dir, 'wrapper.sh')
    const bin = join(dir, 'cli.js')
    writeFileSync(bin, '')
    writeFileSync(wrapperPath, generateServiceWrapper({ nodePath: '/replacement/node', chroxyBin: bin, pathValue: '/bin' }))
    const calls = []
    const checks = checkRuntimeSupport({
      probe: (opts) => {
        calls.push(opts)
        return opts.exe === process.execPath ? passed(opts) : { ok: false, code: 'unsupported-version', exe: opts.exe, node: '22.12.0' }
      },
      includeService: true, serviceState: { wrapperPath, nodePath: process.execPath }, platform: 'linux',
    })
    assert.deepEqual(calls.map(c => c.exe), [process.execPath, '/replacement/node'])
    assert.equal(checks.find(c => c.name === 'Service runtime').status, 'fail')
  })

  it('reports an installed service with an unreadable or unparseable wrapper', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-runtime-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const wrapperPath = join(dir, 'wrapper.sh')
    for (const content of [null, '#!/bin/sh\necho missing exec']) {
      if (content !== null) writeFileSync(wrapperPath, content)
      const checks = checkRuntimeSupport({ probe: passed, includeService: true, serviceState: { wrapperPath }, platform: 'linux' })
      assert.equal(checks.find(c => c.name === 'Service runtime').status, 'fail')
    }
  })
})

it('doctor command opts into service runtime diagnostics', async () => {
  let captured
  const doctor = await import('../src/doctor.js')
  const module = mock.module('../src/doctor.js', { namedExports: { ...doctor, runDoctorChecks: async opts => { captured = opts; return { checks: [], passed: true } } } })
  const log = mock.method(console, 'log', () => {})
  try {
    const { registerDoctorCommand } = await import('../src/cli/doctor-cmd.js')
    const program = new Command()
    registerDoctorCommand(program)
    await program.parseAsync(['doctor'], { from: 'user' })
    assert.equal(captured.includeServiceRuntime, true)
  } finally { module.restore(); log.mock.restore() }
})
