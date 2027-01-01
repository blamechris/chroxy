import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { checkRuntimeSupport } from '../src/doctor.js'
import { generateServiceWrapper } from '../src/service.js'

const passed = ({ exe }) => ({ ok: true, probe: 1, exe, node: '22.13.0' })

describe('doctor runtime support', () => {
  it('probes the current executable and reports lock support', () => {
    const calls = []
    const checks = checkRuntimeSupport({
      probe: (opts) => { calls.push(opts); return passed(opts) },
      serviceState: null, serviceInstalled: false,
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].exe, process.execPath)
    assert.equal(calls[0].keeper.endsWith('/state-keeper.js'), true)
    assert.equal(checks[0].name, 'Runtime lock support')
    assert.equal(checks[0].status, 'pass')
    assert.equal(checks.some(c => c.name === 'Service runtime'), false)
  })

  it('reports a failed lock probe with its reason', () => {
    const checks = checkRuntimeSupport({
      probe: ({ exe }) => ({ ok: false, code: 'lock-failed', exe, detail: 'busy proof failed' }),
      serviceState: null, serviceInstalled: false,
    })
    assert.equal(checks[0].status, 'fail')
    assert.ok(checks[0].message.includes('exclusive SQLite lock'))
  })

  it('probes the installed wrapper target rather than its recorded executable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-runtime-'))
    try {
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
        serviceState: { wrapperPath, nodePath: process.execPath }, platform: 'linux',
      })
      assert.deepEqual(calls.map(c => c.exe), [process.execPath, '/replacement/node'])
      assert.equal(checks.find(c => c.name === 'Service runtime').status, 'fail')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports an installed service with an unreadable or unparseable wrapper', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-runtime-'))
    try {
      const wrapperPath = join(dir, 'wrapper.sh')
      for (const content of [null, '#!/bin/sh\necho missing exec']) {
        if (content !== null) writeFileSync(wrapperPath, content)
        const checks = checkRuntimeSupport({ probe: passed, serviceState: { wrapperPath }, platform: 'linux' })
        assert.equal(checks.find(c => c.name === 'Service runtime').status, 'fail')
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
