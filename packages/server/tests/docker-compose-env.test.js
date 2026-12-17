import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { DockerBackend } from '../src/environments/backends/docker.js'
import { CHROXY_SECRET_DENYLIST, CHROXY_INHERITED_SESSION_ENV, CLAUDE_PARENT_SESSION_ENV } from '../src/utils/spawn-env.js'

describe('DockerBackend compose environment', () => {
  const MARKER = CLAUDE_PARENT_SESSION_ENV[0]
  const MIXED = 'Api_Token'
  const touched = [...CHROXY_SECRET_DENYLIST, ...CHROXY_INHERITED_SESSION_ENV, MARKER, MIXED, 'DOCKER_HOST', 'DOCKER_CONTEXT', 'FIXTURE_PASSTHROUGH']
  let saved
  beforeEach(() => {
    saved = {}
    for (const k of touched) saved[k] = process.env[k]
    for (const k of [...CHROXY_SECRET_DENYLIST, ...CHROXY_INHERITED_SESSION_ENV]) process.env[k] = ['fixture', k.toLowerCase()].join('-')
    process.env.DOCKER_HOST = 'unix:///fixture.sock'
    process.env.DOCKER_CONTEXT = 'fixture-context'
    process.env.FIXTURE_PASSTHROUGH = 'kept'
    process.env[MARKER] = 'parent'
    process.env[MIXED] = 'mixed'
  })
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('up, down and ps calls share one environment without the daemon names', async () => {
    const calls = []
    const psOut = JSON.stringify({ ID: 'abc', Service: 'app', State: 'running' })
    const execFile = (cmd, args, opts, cb) => {
      calls.push({ args, env: opts.env })
      cb(null, args.includes('ps') ? psOut : '', '')
    }
    const backend = new DockerBackend({ _execFile: execFile })
    await backend._composeUp('compose.yml', 'proj', process.cwd())
    await backend._composePrimaryContainerId('proj', 'app')
    await backend._composeServices('proj')
    await backend._composeDown('compose.yml', 'proj', process.cwd())

    assert.equal(calls.length, 4)
    const keySets = calls.map((c) => {
      assert.ok(c.env && typeof c.env === 'object', `${c.args.join(' ')} received an env`)
      return Object.keys(c.env).sort().join('\n')
    })
    for (const c of calls) {
      assert.equal(Object.keys(c.env).some((k) => k.toUpperCase() === 'API_TOKEN'), false, 'no spelling of API_TOKEN')
      for (const k of [...CHROXY_SECRET_DENYLIST, ...CHROXY_INHERITED_SESSION_ENV, MARKER]) {
        assert.equal(Object.hasOwn(c.env, k), false, `${k} absent from ${c.args.join(' ')}`)
      }
      assert.equal(c.env.DOCKER_HOST, 'unix:///fixture.sock')
      assert.equal(c.env.DOCKER_CONTEXT, 'fixture-context')
      assert.equal(c.env.FIXTURE_PASSTHROUGH, 'kept')
    }
    assert.equal(new Set(keySets).size, 1, 'all four compose calls use the same keys')
  })
})
