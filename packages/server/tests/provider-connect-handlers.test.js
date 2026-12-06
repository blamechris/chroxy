import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { settingsHandlers } from '../src/handlers/settings-handlers.js'
import { getRegisteredProviderNames, getProvider, unregisterConfigProvider } from '../src/providers.js'
import { getRegistryForProvider } from '../src/models.js'
import { resetModelDiscoverySlot, _resetModelDiscoveryStateForTests } from '../src/model-discovery.js'
import { resolveAnthropicCompatibleApiKey } from '../src/anthropic-compatible-session.js'
import { readStoredField, setStoredField, _setCredentialKeychainForTests, _setCredentialDurabilityForTests } from '../src/credential-store.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { removeOpenRouterPreset, applyOpenRouterPreset } from '../src/cli/providers-cmd.js'
import { redactSensitive } from '../src/logger.js'
import { nsCtx } from './test-helpers.js'
import { BOUND_DENIED_MESSAGE_TYPES, refuseBoundMessage } from '../src/bound-client-policy.js'
import { PRINCIPAL_DENIED_MESSAGE_TYPES, dispatchPolicyFor } from '../src/principal-policy.js'
import { principalClient } from './principal-test-helpers.js'

const __sandboxConfigDir = process.env.CHROXY_CONFIG_DIR

// Key-shaped values are assembled at run time so no key-shaped literal is committed.
const KEY = 'sk-or-v1-' + 'a1'.repeat(32)
const OTHER_KEY = 'sk-or-v1-' + 'b2'.repeat(32)

const connect = settingsHandlers.provider_connect
const disconnect = settingsHandlers.provider_disconnect
const status = settingsHandlers.provider_connection_status

const primary = () => ({ id: 'c-primary', authenticated: true, isPrimaryToken: true, boundSessionId: null, pairingCredential: null })
const paired = () => ({ id: 'c-paired', authenticated: true, isPrimaryToken: false, boundSessionId: null, pairingCredential: 'pair-token' })
const pairedPrimaryFlag = () => ({ id: 'c-paired2', authenticated: true, isPrimaryToken: true, boundSessionId: null, pairingCredential: 'pair-token' })
const bound = () => ({ id: 'c-bound', authenticated: true, isPrimaryToken: true, boundSessionId: 'sess-1', pairingCredential: null })
const principal = () => principalClient()

const MODELS_BODY = {
  data: [
    { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', context_length: 200000, pricing: { prompt: '0.000003', completion: '0.000015' } },
    { id: 'meta-llama/llama-4', name: 'Llama 4', context_length: 128000, pricing: { prompt: '0.000001', completion: '0.000002' } },
    { id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', context_length: 64000, pricing: { prompt: '0.0000005', completion: '0.000001' } },
  ],
}

function makeFetch({ keyStatus = 200, keyBody = { data: { limit_remaining: 5 } }, keyThrows = false, models = MODELS_BODY } = {}) {
  const calls = []
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), auth: init.headers?.authorization })
    if (String(url).endsWith('/api/v1/key')) {
      if (keyThrows) throw new Error('boom ' + KEY)
      return { ok: keyStatus >= 200 && keyStatus < 300, status: keyStatus, json: async () => keyBody }
    }
    if (String(url).endsWith('/api/v1/models')) {
      return { ok: models !== null, status: models !== null ? 200 : 503, json: async () => models }
    }
    throw new Error('unexpected url ' + url)
  }
  fn.calls = calls
  return fn
}

describe('provider connect handlers (#9579)', () => {
  let tmpHome, cfgPath, logs, listener, savedEnv, sent, ws, ctx, fetchFn

  const credsPath = () => join(process.env.CHROXY_CONFIG_DIR, 'credentials.json')

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'chroxy-provider-connect-'))
    savedEnv = { HOME: process.env.HOME, OR: process.env.OPENROUTER_API_KEY, disable: process.env.CHROXY_CRED_DISABLE_KEYCHAIN }
    process.env.HOME = tmpHome
    process.env.CHROXY_CONFIG_DIR = join(tmpHome, '.chroxy')
    delete process.env.OPENROUTER_API_KEY
    cfgPath = join(process.env.CHROXY_CONFIG_DIR, 'config.json')
    logs = []
    listener = (e) => logs.push(`${e.component} ${e.level} ${e.message}`)
    addLogListener(listener)
    sent = []
    ws = { readyState: 1, send: mock.fn((s) => sent.push(JSON.parse(s))) }
    fetchFn = makeFetch()
    ctx = nsCtx({ send: mock.fn((_w, m) => sent.push(m)), broadcast: mock.fn((m) => sent.push({ __broadcast: m })) })
    ctx.openRouterConnectDeps = { fetchFn, configPath: cfgPath }
    unregisterConfigProvider('openrouter')
    _resetModelDiscoveryStateForTests()
  })

  afterEach(() => {
    removeLogListener(listener)
    unregisterConfigProvider('openrouter')
    resetModelDiscoverySlot('openrouter')
    _setCredentialKeychainForTests(null)
    _setCredentialDurabilityForTests(null)
    process.env.HOME = savedEnv.HOME
    process.env.CHROXY_CONFIG_DIR = __sandboxConfigDir
    if (savedEnv.OR === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = savedEnv.OR
    rmSync(tmpHome, { recursive: true, force: true })
  })

  const everything = () => JSON.stringify({ sent, logs, mockCalls: ctx.transport.send.mock.calls.map((c) => c.arguments[1]) })
  const configBytes = () => (existsSync(cfgPath) ? readFileSync(cfgPath, 'utf-8') : '')
  const credBytes = () => (existsSync(credsPath()) ? readFileSync(credsPath(), 'utf-8') : '')
  const last = () => sent[sent.length - 1]

  describe('strict-primary gate', () => {
    for (const [label, mk] of [['paired', paired], ['paired with primary flag', pairedPrimaryFlag], ['bound', bound], ['principal', principal]]) {
      for (const [type, handler, msg] of [
        ['provider_connect', connect, { type: 'provider_connect', requestId: 'r1', provider: 'openrouter', apiKey: KEY }],
        ['provider_disconnect', disconnect, { type: 'provider_disconnect', requestId: 'r1', provider: 'openrouter' }],
        ['provider_connection_status', status, { type: 'provider_connection_status', requestId: 'r1', provider: 'openrouter' }],
      ]) {
        it(`refuses a ${label} client for ${type} and writes nothing`, async () => {
          await handler(ws, mk(), msg, ctx)
          assert.equal(last().code, 'PROVIDER_CONNECT_FORBIDDEN')
          assert.equal(last().requestId, 'r1')
          assert.equal(fetchFn.calls.length, 0, 'no network request')
          assert.equal(existsSync(credsPath()), false, 'no credential file')
          assert.equal(existsSync(cfgPath), false, 'no config file')
          assert.equal(getRegisteredProviderNames().includes('openrouter'), false)
          assert.equal(everything().includes(KEY), false)
        })
      }
    }

    it('refuses a client with no primary stamp at all', async () => {
      await connect(ws, { id: 'x', authenticated: true }, { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.equal(last().code, 'PROVIDER_CONNECT_FORBIDDEN')
      assert.equal(fetchFn.calls.length, 0)
    })
  })

  describe('connect', () => {
    it('validates, stores, writes config without the key, registers live and reports the model count', async () => {
      await connect(ws, primary(), { type: 'provider_connect', requestId: 'r2', provider: 'openrouter', apiKey: `  ${KEY}\n` }, ctx)
      const reply = last()
      assert.equal(reply.type, 'provider_connection')
      assert.equal(reply.requestId, 'r2')
      assert.equal(reply.connected, true)
      assert.equal(reply.modelCount, 3)
      assert.equal(reply.keySource, 'store')
      assert.equal(reply.envOverrides, false)
      assert.equal(reply.restartRequired, false)

      // key check used the trimmed key against the constant URL
      assert.equal(fetchFn.calls[0].url, 'https://openrouter.ai/api/v1/key')
      assert.equal(fetchFn.calls[0].auth, `Bearer ${KEY}`)

      assert.equal(readStoredField('openrouterApiKey').value, KEY)
      const cfg = JSON.parse(configBytes())
      assert.equal(cfg.providers.anthropicCompatible.length, 1)
      assert.equal(cfg.providers.anthropicCompatible[0].id, 'openrouter')
      assert.equal(cfg.providers.anthropicCompatible[0].credentialsKey, 'openrouterApiKey')

      assert.ok(getRegisteredProviderNames().includes('openrouter'))
      const ids = getRegistryForProvider('openrouter').getModels().map((m) => m.value ?? m.id)
      assert.ok(ids.includes('meta-llama/llama-4'), `registry has the discovered models (${ids.join(',')})`)
      assert.equal(ctx.transport.broadcast.mock.callCount(), 0, 'nothing is broadcast')
    })

    it('never leaks the key to any message, log line or config.json', async () => {
      await connect(ws, primary(), { type: 'provider_connect', requestId: 'r', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.equal(last().connected, true)
      assert.equal(everything().includes(KEY), false, 'key in sent frames or logs')
      assert.equal(configBytes().includes(KEY), false, 'key in config.json')
      assert.ok(logs.some((l) => l.includes('OpenRouter connected (3 models)')))
    })

    it('reports the env override when OPENROUTER_API_KEY is set', async () => {
      process.env.OPENROUTER_API_KEY = OTHER_KEY
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.equal(last().envOverrides, true)
      assert.equal(last().keySource, 'env')
      assert.equal(everything().includes(OTHER_KEY), false)
    })

    it('connects with a warning when the catalog cannot be loaded', async () => {
      fetchFn = makeFetch({ models: null })
      ctx.openRouterConnectDeps.fetchFn = fetchFn
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.equal(last().connected, true)
      assert.equal(last().modelCount, null)
      assert.equal(typeof last().warning, 'string')
    })

    it('is idempotent: a second connect keeps one config entry', async () => {
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: OTHER_KEY }, ctx)
      assert.equal(JSON.parse(configBytes()).providers.anthropicCompatible.length, 1)
      assert.equal(readStoredField('openrouterApiKey').value, OTHER_KEY)
    })

    it('preserves unrelated config and entries', async () => {
      mkdirSync(process.env.CHROXY_CONFIG_DIR, { recursive: true })
      writeFileSync(cfgPath, JSON.stringify({ port: 9999, providers: { anthropicCompatible: [{ id: 'mine', baseUrl: 'http://localhost:1/', defaultModel: 'm' }] } }))
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      const cfg = JSON.parse(configBytes())
      assert.equal(cfg.port, 9999)
      assert.deepEqual(cfg.providers.anthropicCompatible.map((e) => e.id), ['mine', 'openrouter'])
    })

    for (const [name, opts, code] of [
      ['rejected key (401)', { keyStatus: 401 }, 'PROVIDER_KEY_REJECTED'],
      ['rejected key (403)', { keyStatus: 403 }, 'PROVIDER_KEY_REJECTED'],
      ['no credit (402)', { keyStatus: 402 }, 'PROVIDER_NO_CREDIT'],
      ['no credit (limit_remaining 0)', { keyBody: { data: { limit_remaining: 0 } } }, 'PROVIDER_NO_CREDIT'],
      ['unreachable (network)', { keyThrows: true }, 'PROVIDER_UNREACHABLE'],
      ['unreachable (5xx)', { keyStatus: 503 }, 'PROVIDER_UNREACHABLE'],
    ]) {
      it(`${name}: error ${code}, nothing persisted, no leak`, async () => {
        fetchFn = makeFetch(opts)
        ctx.openRouterConnectDeps.fetchFn = fetchFn
        await connect(ws, primary(), { type: 'provider_connect', requestId: 'r9', provider: 'openrouter', apiKey: KEY }, ctx)
        assert.equal(last().type, 'error')
        assert.equal(last().code, code)
        assert.equal(last().requestId, 'r9')
        assert.equal(readStoredField('openrouterApiKey').value, null, 'no stored field')
        assert.equal(configBytes(), '', 'no config written')
        assert.equal(getRegisteredProviderNames().includes('openrouter'), false)
        assert.equal(everything().includes(KEY), false)
      })
    }

    it('rejects a key without the sk-or- prefix before any network call', async () => {
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: 'sk-ant-' + 'x'.repeat(40) }, ctx)
      assert.equal(last().code, 'INVALID_REQUEST')
      assert.equal(fetchFn.calls.length, 0)
    })

    it('rejects an unsupported provider and an empty key', async () => {
      await connect(ws, primary(), { type: 'provider_connect', provider: 'evil', apiKey: KEY }, ctx)
      assert.equal(last().code, 'INVALID_REQUEST')
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: '   ' }, ctx)
      assert.equal(last().code, 'INVALID_REQUEST')
      assert.equal(fetchFn.calls.length, 0)
    })

    it('rolls the stored key back when config.json cannot be written', async () => {
      setStoredField('openrouterApiKey', OTHER_KEY)
      ctx.openRouterConnectDeps.writeConfig = () => { throw new Error('disk full') }
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.equal(last().code, 'PROVIDER_CONNECT_FAILED')
      assert.equal(readStoredField('openrouterApiKey').value, OTHER_KEY, 'prior key restored')
      assert.equal(everything().includes(KEY), false)
    })

    it('a key written under an encrypted store resolves through the compat resolver', async () => {
      const store = new Map()
      _setCredentialKeychainForTests({
        isKeychainAvailable: () => true,
        getToken: (s) => store.get(s) ?? null,
        setToken: (t, s) => { store.set(s, t) },
      })
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.equal(last().connected, true)
      assert.equal(credBytes().includes(KEY), false, 'ciphertext on disk')
      const resolved = resolveAnthropicCompatibleApiKey(getProvider('openrouter').compatEntry)
      assert.equal(resolved.key, KEY)
      assert.equal(resolved.source, 'file')
    })
  })

  describe('authority outlives the handler entry (#9579 review)', () => {
    const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

    it('a connection revoked while the key check is in flight writes and registers nothing', async () => {
      let authorized = true
      ctx.transport.isConnectionAuthorized = () => authorized
      const gate = deferred()
      const started = deferred()
      const base = makeFetch()
      ctx.openRouterConnectDeps.fetchFn = async (url, init) => {
        if (String(url).endsWith('/api/v1/key')) { started.resolve(); await gate.promise }
        return base(url, init)
      }
      const pending = connect(ws, primary(), { type: 'provider_connect', requestId: 'rv', provider: 'openrouter', apiKey: KEY }, ctx)
      await started.promise // the key check is in flight: queue entry already passed
      authorized = false
      gate.resolve()
      await pending
      assert.equal(last().code, 'PROVIDER_CONNECT_FORBIDDEN')
      assert.equal(last().requestId, 'rv')
      assert.equal(readStoredField('openrouterApiKey').value, null)
      assert.equal(configBytes(), '')
      assert.equal(getRegisteredProviderNames().includes('openrouter'), false)
      assert.equal(everything().includes(KEY), false)
    })

    it('a disconnect revoked while waiting in the queue changes nothing', async () => {
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      let authorized = true
      ctx.transport.isConnectionAuthorized = () => authorized
      const gate = deferred()
      const base = makeFetch()
      ctx.openRouterConnectDeps.fetchFn = async (url, init) => {
        if (String(url).endsWith('/api/v1/key')) await gate.promise
        return base(url, init)
      }
      const holder = connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: OTHER_KEY }, ctx)
      const queued = disconnect(ws, primary(), { type: 'provider_disconnect', requestId: 'dq', provider: 'openrouter' }, ctx)
      authorized = false
      gate.resolve()
      await holder
      await queued
      assert.equal(last().code, 'PROVIDER_CONNECT_FORBIDDEN')
      assert.equal(JSON.parse(configBytes()).providers.anthropicCompatible.length, 1)
      assert.ok(getRegisteredProviderNames().includes('openrouter'))
    })
  })

  describe('robustness (#9579 review)', () => {
    it('a stalled key-check body times out and the queue keeps moving', { timeout: 5000 }, async () => {
      ctx.openRouterConnectDeps.timeoutMs = 40
      ctx.openRouterConnectDeps.fetchFn = async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) })
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.equal(last().code, 'PROVIDER_UNREACHABLE')
      assert.equal(readStoredField('openrouterApiKey').value, null)
      await disconnect(ws, primary(), { type: 'provider_disconnect', provider: 'openrouter' }, ctx)
      assert.equal(last().type, 'provider_connection')
      assert.equal(last().connected, false)
    })

    it('says plainly that the new key may remain when the rollback fails', async () => {
      setStoredField('someOtherField', 'x') // siblings force the rollback to be a rewrite
      let failNow = false
      _setCredentialDurabilityForTests(() => { if (failNow) throw new Error('fsync boom') })
      ctx.openRouterConnectDeps.writeConfig = () => { failNow = true; throw new Error('disk full') }
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.equal(last().code, 'PROVIDER_CONNECT_FAILED')
      assert.match(last().message, /may still be stored/)
      assert.match(last().message, /Disconnect/)
      assert.doesNotMatch(last().message, /nothing was saved/)
      assert.equal(everything().includes(KEY), false)
    })

    // Windows has no directory fsync (confirmRenameDurable skips it there), so a
    // durable write can never come back unconfirmed on win32.
    it('surfaces an unconfirmed durable write as a warning on success', { skip: process.platform === 'win32' ? 'no directory fsync on Windows, so durability is never unconfirmed' : false }, async () => {
      _setCredentialDurabilityForTests((_t, opts) => { if (opts?.isDir) throw new Error('dir fsync boom') })
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.equal(last().connected, true)
      assert.match(last().warning, /could not confirm it is durable/)
      assert.equal(everything().includes(KEY), false)
    })
  })

  describe('review follow-ups (#9579)', () => {
    it('disconnect unregisters the provider even when the key delete fails, and names the orphaned field', async () => {
      setStoredField('someOtherField', 'x')
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.ok(getRegisteredProviderNames().includes('openrouter'))
      _setCredentialDurabilityForTests(() => { throw new Error('fsync boom') })
      await disconnect(ws, primary(), { type: 'provider_disconnect', requestId: 'da', provider: 'openrouter' }, ctx)
      assert.equal(last().code, 'PROVIDER_DISCONNECT_FAILED')
      assert.match(last().message, /openrouterApiKey/)
      assert.equal(getRegisteredProviderNames().includes('openrouter'), false)
      assert.deepEqual(JSON.parse(configBytes()).providers.anthropicCompatible, [])
      assert.equal(everything().includes(KEY), false)
    })

    it('warns when the legacy providers id-list was converted', async () => {
      mkdirSync(process.env.CHROXY_CONFIG_DIR, { recursive: true })
      writeFileSync(cfgPath, JSON.stringify({ providers: ['claude-sdk'] }))
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.equal(last().connected, true)
      assert.match(last().warning, /legacy 'providers' id-list/)
    })

    for (const [name, bad] of [['a space', `${KEY} x`], ['an embedded newline', `${KEY}\nINJECT`], ['a quote', `${KEY}"`]]) {
      it(`rejects a key with ${name} as INVALID_REQUEST before any network call`, async () => {
        await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: bad }, ctx)
        assert.equal(last().code, 'INVALID_REQUEST')
        assert.equal(fetchFn.calls.length, 0)
        assert.equal(everything().includes(KEY), false)
      })
    }

    it('includes the credential store\'s own reason when saving the key fails', async () => {
      _setCredentialDurabilityForTests(() => { throw new Error('fsync boom') })
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      assert.equal(last().code, 'PROVIDER_CONNECT_FAILED')
      assert.match(last().message, /fsync boom/)
      assert.equal(configBytes(), '')
      assert.equal(everything().includes(KEY), false)
    })

    it('the real dispatch gates refuse the three types for a bound client and a principal, and they stay classified', () => {
      for (const type of ['provider_connect', 'provider_disconnect', 'provider_connection_status']) {
        assert.ok(Object.hasOwn(BOUND_DENIED_MESSAGE_TYPES, type), `${type} must be classified in BOUND_DENIED_MESSAGE_TYPES`)
        assert.ok(Object.hasOwn(PRINCIPAL_DENIED_MESSAGE_TYPES, type), `${type} must be classified in PRINCIPAL_DENIED_MESSAGE_TYPES`)
        const msg = { type, requestId: 'r', provider: 'openrouter' }
        for (const client of [bound(), principal()]) {
          const out = []
          const gateCtx = { transport: { send: (_w, m) => out.push(m) }, sessions: { sessionManager: { getSession: () => null } } }
          const refused = dispatchPolicyFor(client)({ readyState: 1, send: (m) => out.push(JSON.parse(m)) }, client, msg, gateCtx)
          assert.equal(refused, true, `${type} must be refused for ${client.id}`)
        }
        // A bound client the dispatch layer would let through is not asserted here: refuseBoundMessage is allowlist-closed.
        assert.equal(refuseBoundMessage({ readyState: 1, send() {} }, bound(), msg, { transport: { send() {} }, sessions: { sessionManager: { getSession: () => null } } }), true)
      }
    })
  })

  describe('disconnect', () => {
    it('removes config entry, stored key and live registration; no leak', async () => {
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      await disconnect(ws, primary(), { type: 'provider_disconnect', requestId: 'd1', provider: 'openrouter' }, ctx)
      const reply = last()
      assert.equal(reply.type, 'provider_connection')
      assert.equal(reply.requestId, 'd1')
      assert.equal(reply.connected, false)
      assert.equal(getRegisteredProviderNames().includes('openrouter'), false)
      assert.equal(readStoredField('openrouterApiKey').value, null)
      assert.deepEqual(JSON.parse(configBytes()).providers.anthropicCompatible, [])
      assert.equal(everything().includes(KEY), false)
      assert.equal(configBytes().includes(KEY), false)
    })

    it('notes an env override and running sessions', async () => {
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      process.env.OPENROUTER_API_KEY = OTHER_KEY
      ctx.sessions = { sessionManager: { listSessions: () => [{ provider: 'openrouter' }] } }
      await disconnect(ws, primary(), { type: 'provider_disconnect', provider: 'openrouter' }, ctx)
      assert.equal(last().envOverrides, true)
      assert.match(last().warning, /OPENROUTER_API_KEY/)
      assert.match(last().warning, /Running OpenRouter sessions/)
      assert.equal(everything().includes(OTHER_KEY), false)
    })

    it('is a harmless no-op when never connected', async () => {
      await disconnect(ws, primary(), { type: 'provider_disconnect', provider: 'openrouter' }, ctx)
      assert.equal(last().connected, false)
    })

    it('never unregisters a built-in provider', () => {
      assert.equal(unregisterConfigProvider('claude-sdk'), false)
      assert.ok(getRegisteredProviderNames().includes('claude-sdk'))
    })
  })

  describe('status', () => {
    it('reports disconnected, then connected, without any key material', async () => {
      await status(ws, primary(), { type: 'provider_connection_status', requestId: 's1', provider: 'openrouter' }, ctx)
      assert.equal(last().connected, false)
      assert.equal(last().requestId, 's1')
      await connect(ws, primary(), { type: 'provider_connect', provider: 'openrouter', apiKey: KEY }, ctx)
      await status(ws, primary(), { type: 'provider_connection_status', provider: 'openrouter' }, ctx)
      assert.equal(last().connected, true)
      assert.equal(last().keySource, 'store')
      assert.equal(last().modelCount, 3)
      assert.equal(everything().includes(KEY), false)
      assert.equal(everything().includes('sk-or-'), false)
    })
  })

  describe('pure helpers', () => {
    it('removeOpenRouterPreset removes only the openrouter entry', () => {
      const { config } = applyOpenRouterPreset({ x: 1, providers: { anthropicCompatible: [{ id: 'mine' }] } })
      const out = removeOpenRouterPreset(config)
      assert.equal(out.removed, true)
      assert.deepEqual(out.config.providers.anthropicCompatible, [{ id: 'mine' }])
      assert.equal(out.config.x, 1)
      assert.equal(removeOpenRouterPreset({}).removed, false)
      assert.equal(removeOpenRouterPreset({ providers: ['claude-sdk'] }).removed, false)
    })

    it('redaction masks an OpenRouter key', () => {
      assert.equal(redactSensitive(`oops ${KEY} oops`).includes(KEY), false)
    })
  })
})
