import { describe, it, mock, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { CHROXY_SECRET_DENYLIST } from '../src/utils/chroxy-secret-names.js'

const require = createRequire(import.meta.url)

// Alternate spellings of every denylist name, seeded alongside the exact ones.
const SEEDED = [...CHROXY_SECRET_DENYLIST, 'Api_Token', 'chroxy_ingest_secret']
const isSecretName = (key) => CHROXY_SECRET_DENYLIST.includes(key.toUpperCase())

describe('child processes started while modules load and by resolveBinary', () => {
  let saved
  let calls
  const handles = []

  beforeEach(() => {
    saved = {}
    for (const k of [...SEEDED, 'FIXTURE_PASSTHROUGH']) saved[k] = process.env[k]
    for (const k of SEEDED) process.env[k] = ['fixture', k.toLowerCase()].join('-')
    process.env.FIXTURE_PASSTHROUGH = 'kept'
    calls = []
  })

  afterEach(() => {
    while (handles.length) handles.pop().restore()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  // Wrap every process-starting export: record the environment the child would
  // inherit (the options' env, or the process environment when none is given),
  // then run the real function.
  function observeChildProcesses() {
    const real = require('node:child_process')
    const wrapped = { ...real }
    for (const fn of ['execFileSync', 'execSync', 'spawnSync', 'execFile', 'exec', 'spawn', 'fork']) {
      wrapped[fn] = (...args) => {
        const opts = args.find((a) => a && typeof a === 'object' && !Array.isArray(a))
        calls.push({ fn, file: String(args[0]), args: Array.isArray(args[1]) ? args[1].map(String) : [], env: { ...(opts?.env ?? process.env) } })
        return real[fn](...args)
      }
    }
    handles.push(mock.module('node:child_process', { namedExports: wrapped, defaultExport: wrapped }))
  }

  const names = (env) => Object.keys(env).filter(isSecretName)

  it('no process started while the server module graph loads carries a denylist name', async () => {
    observeChildProcesses()
    await import('../src/server-cli.js')
    assert.ok(calls.length > 0, 'at least one process start was observed while loading')
    const finder = process.platform === 'win32' ? 'where' : 'which'
    assert.ok(
      calls.some((c) => c.fn === 'execFileSync' && c.file === finder && c.args[0] === 'git'),
      'the lookup for git was observed',
    )
    for (const c of calls) assert.deepEqual(names(c.env), [], `${c.fn} ${c.file}`)
  })

  it('resolveBinary hands its lookup process an environment without the names', async () => {
    observeChildProcesses()
    const { resolveBinary } = await import('../src/utils/resolve-binary.js')
    calls.length = 0
    resolveBinary('git', [])
    const lookup = calls.find((c) => c.fn === 'execFileSync')
    assert.ok(lookup, 'the lookup ran')
    assert.deepEqual(names(lookup.env), [])
    assert.equal(lookup.env.FIXTURE_PASSTHROUGH, 'kept')
    assert.ok(Object.keys(lookup.env).some((k) => k.toUpperCase() === 'PATH'), 'PATH is still passed')
  })

  it('resolveBinary does not change the daemon environment', async () => {
    const { resolveBinary } = await import('../src/utils/resolve-binary.js')
    resolveBinary('git', [])
    for (const k of SEEDED) assert.equal(Object.hasOwn(process.env, k), true, k)
  })
})
