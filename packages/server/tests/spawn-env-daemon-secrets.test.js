import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  CHROXY_SECRET_DENYLIST,
  CHROXY_INHERITED_SESSION_ENV,
  buildClaudeLaunchEnv,
  removeChroxySecretsFromEnv,
} from '../src/utils/spawn-env.js'
import { resolveStartupApiToken } from '../src/server-cli.js'

const tok = (...parts) => ['fixture', ...parts].join('-')
const API = tok('api', 'value')
const INGEST = tok('ingest', 'value')

describe('removeChroxySecretsFromEnv', () => {
  it('deletes every denylist name in place and leaves other keys', () => {
    const env = { API_TOKEN: API, CHROXY_INGEST_SECRET: INGEST, PATH: '/bin', HOME: '/h' }
    const out = removeChroxySecretsFromEnv(env)
    assert.equal(out, env)
    for (const k of CHROXY_SECRET_DENYLIST) assert.equal(Object.hasOwn(env, k), false, k)
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH'])
  })
})

describe('buildClaudeLaunchEnv daemon names', () => {
  it('omits the denylist and per-session names, passes the rest, does not mutate the input', () => {
    const base = { PATH: '/bin', HOME: '/h', API_TOKEN: API, CHROXY_INGEST_SECRET: INGEST }
    for (const k of CHROXY_INHERITED_SESSION_ENV) base[k] = 'x'
    const before = { ...base }
    const out = buildClaudeLaunchEnv(base)
    assert.notEqual(out, base)
    assert.equal(CHROXY_INHERITED_SESSION_ENV.length, 4)
    for (const k of [...CHROXY_SECRET_DENYLIST, ...CHROXY_INHERITED_SESSION_ENV]) {
      assert.equal(Object.hasOwn(out, k), false, k)
    }
    assert.equal(out.PATH, '/bin')
    assert.equal(out.HOME, '/h')
    assert.deepEqual(base, before)
  })
})

describe('resolveStartupApiToken', () => {
  let saved
  beforeEach(() => {
    saved = { API_TOKEN: process.env.API_TOKEN, CHROXY_INGEST_SECRET: process.env.CHROXY_INGEST_SECRET }
    process.env.API_TOKEN = API
    process.env.CHROXY_INGEST_SECRET = INGEST
  })
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('returns the env token and leaves neither name in process.env', () => {
    const token = resolveStartupApiToken({ config: {}, noAuth: false, readKeychainToken: () => null })
    assert.equal(token, API)
    assert.equal(Object.hasOwn(process.env, 'API_TOKEN'), false)
    assert.equal(Object.hasOwn(process.env, 'CHROXY_INGEST_SECRET'), false)
  })

  it('keeps the precedence config > keychain > env', () => {
    assert.equal(resolveStartupApiToken({ config: { apiToken: 'c' }, noAuth: false, readKeychainToken: () => 'k' }), 'c')
    process.env.API_TOKEN = API
    assert.equal(resolveStartupApiToken({ config: {}, noAuth: false, readKeychainToken: () => 'k' }), 'k')
    assert.equal(Object.hasOwn(process.env, 'API_TOKEN'), false)
  })

  it('returns null without auth and still removes the names', () => {
    assert.equal(resolveStartupApiToken({ config: { apiToken: 'c' }, noAuth: true, readKeychainToken: () => 'k' }), null)
    assert.equal(Object.hasOwn(process.env, 'API_TOKEN'), false)
  })

  it('a child started afterwards with default inheritance has neither name', () => {
    resolveStartupApiToken({ config: {}, noAuth: false, readKeychainToken: () => null })
    const out = execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'], { encoding: 'utf-8' })
    const keys = JSON.parse(out)
    assert.ok(Array.isArray(keys) && keys.length > 0, 'child printed its environment')
    for (const k of CHROXY_SECRET_DENYLIST) assert.equal(keys.includes(k), false, k)
  })
})
