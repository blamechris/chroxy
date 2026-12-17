import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  CHROXY_SECRET_DENYLIST,
  CHROXY_INHERITED_SESSION_ENV,
  CLAUDE_PARENT_SESSION_ENV,
  buildClaudeLaunchEnv,
  removeChroxySecretsFromEnv,
} from '../src/utils/spawn-env.js'
import { resolveStartupApiToken, takeStartupSecrets } from '../src/server-cli.js'

const tok = (...parts) => ['fixture', ...parts].join('-')
const API = tok('api', 'value')
const INGEST = tok('ingest', 'value')

// Alternate spellings of every denylist name.
const mixedCase = (name) => name.toLowerCase().replace(/(^|_)([a-z])/g, (_m, sep, ch) => sep + ch.toUpperCase())

describe('removeChroxySecretsFromEnv', () => {
  it('deletes every denylist name in place and leaves other keys', () => {
    const env = { API_TOKEN: API, CHROXY_INGEST_SECRET: INGEST, PATH: '/bin', HOME: '/h' }
    const out = removeChroxySecretsFromEnv(env)
    assert.equal(out, env)
    for (const k of CHROXY_SECRET_DENYLIST) assert.equal(Object.hasOwn(env, k), false, k)
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH'])
  })

  it('deletes differently cased spellings of the names', () => {
    const env = { PATH: '/bin' }
    for (const k of CHROXY_SECRET_DENYLIST) {
      env[mixedCase(k)] = API
      env[k.toLowerCase()] = API
    }
    removeChroxySecretsFromEnv(env)
    assert.deepEqual(Object.keys(env), ['PATH'])
  })
})

describe('removeChroxySecretsFromEnv name matching', () => {
  it('matches ASCII letter case only', () => {
    const dotlessI = 'AP' + String.fromCodePoint(0x131) + '_TOKEN'
    const longS = 'CHROXY_INGE' + String.fromCodePoint(0x17f) + 'T_SECRET'
    const env = { PATH: '/bin', [dotlessI]: API, [longS]: INGEST, chroxy_ingest_secret: INGEST, Api_Token: API }
    removeChroxySecretsFromEnv(env)
    assert.deepEqual(Object.keys(env).sort(), ['PATH', dotlessI, longS].sort())
  })
})

describe('buildClaudeLaunchEnv daemon names', () => {
  it('omits the denylist and per-session names, passes the rest, does not mutate the input', () => {
    const base = { PATH: '/bin', HOME: '/h', API_TOKEN: API, CHROXY_INGEST_SECRET: INGEST }
    for (const k of CHROXY_INHERITED_SESSION_ENV) base[k] = 'x'
    const before = { ...base }
    const out = buildClaudeLaunchEnv(base)
    assert.notEqual(out, base)
    for (const k of [...CHROXY_SECRET_DENYLIST, ...CHROXY_INHERITED_SESSION_ENV]) {
      assert.equal(Object.hasOwn(out, k), false, k)
    }
    assert.equal(out.PATH, '/bin')
    assert.equal(out.HOME, '/h')
    assert.deepEqual(base, before)
  })

  it('omits differently cased spellings of the denylist names', () => {
    const base = { PATH: '/bin' }
    for (const k of CHROXY_SECRET_DENYLIST) base[mixedCase(k)] = API
    const out = buildClaudeLaunchEnv(base)
    assert.deepEqual(Object.keys(out), ['PATH'])
    assert.equal(Object.keys(base).length, 1 + CHROXY_SECRET_DENYLIST.length)
  })

  it('omits the parent-session markers', () => {
    const base = { PATH: '/bin' }
    for (const k of CLAUDE_PARENT_SESSION_ENV) base[k] = 'x'
    assert.deepEqual(Object.keys(buildClaudeLaunchEnv(base)), ['PATH'])
  })
})

describe('takeStartupSecrets and resolveStartupApiToken', () => {
  let saved
  beforeEach(() => {
    saved = {}
    for (const k of CHROXY_SECRET_DENYLIST) saved[k] = process.env[k]
    process.env.API_TOKEN = API
    process.env.CHROXY_INGEST_SECRET = INGEST
  })
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('returns the captured API_TOKEN and leaves neither name in process.env', () => {
    assert.equal(takeStartupSecrets(), API)
    for (const k of CHROXY_SECRET_DENYLIST) assert.equal(Object.hasOwn(process.env, k), false, k)
  })

  it('keeps the precedence config > keychain > captured value', () => {
    const read = () => 'k'
    assert.equal(resolveStartupApiToken({ config: { apiToken: 'c' }, noAuth: false, envApiToken: API, readKeychainToken: read }), 'c')
    assert.equal(resolveStartupApiToken({ config: {}, noAuth: false, envApiToken: API, readKeychainToken: read }), 'k')
    assert.equal(resolveStartupApiToken({ config: {}, noAuth: false, envApiToken: API, readKeychainToken: () => null }), API)
  })

  it('returns null without auth and does not read the keychain', () => {
    let reads = 0
    const out = resolveStartupApiToken({ config: { apiToken: 'c' }, noAuth: true, envApiToken: API, readKeychainToken: () => { reads++; return 'k' } })
    assert.equal(out, null)
    assert.equal(reads, 0)
  })

  it('removes every denylist name even when the token is not needed', () => {
    takeStartupSecrets()
    for (const k of CHROXY_SECRET_DENYLIST) assert.equal(Object.hasOwn(process.env, k), false, k)
  })

  it('a child started afterwards with default inheritance has neither name', () => {
    takeStartupSecrets()
    const out = execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'], { encoding: 'utf-8' })
    const keys = JSON.parse(out)
    assert.ok(Array.isArray(keys) && keys.length > 0, 'child printed its environment')
    for (const k of CHROXY_SECRET_DENYLIST) assert.equal(keys.includes(k), false, k)
  })
})
