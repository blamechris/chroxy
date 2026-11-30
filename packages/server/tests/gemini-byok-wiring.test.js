/**
 * #9418 — the wiring around `gemini-byok` that the provider tests did not reach:
 * the thinking level through the REAL `set_thinking_level` path, credential
 * aliases on explicit connections, bounded model discovery, endpoint posture,
 * tool-use prompt tokens, and a tool call reaching the PermissionManager.
 *
 * Streams and fetches are synthetic. No network, no real key: every
 * credential-shaped value is assembled at run time.
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, chmodSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReadableStream } from 'node:stream/web'

import { GeminiByokSession } from '../src/gemini-byok-session.js'
import {
  GEMINI_MODELS_LIMITS,
  fetchGeminiModels,
  refreshGeminiModels,
  resolveGeminiApiBaseUrl,
  _resetGeminiModelsCacheForTest,
} from '../src/gemini-models.js'
import { createAnthropicGeminiShimClient, normalizeGeminiBaseUrl } from '../src/anthropic-gemini-shim.js'
import { anthropicRequestToGemini, geminiThinkingRoster, mapGeminiUsage } from '../src/anthropic-gemini-translate.js'
import { getProvider, _resetCredsCacheForTest } from '../src/providers.js'
import { getRegistryForProvider, _resetProviderRegistryCacheForTests } from '../src/models.js'
import { AgentConnectionRegistry } from '../src/agent-connections.js'
import { settingsHandlers, resolveSessionThinkingLevels } from '../src/handlers/settings-handlers.js'
import { buildThinkingLevelChanged } from '../src/thinking-level-wire.js'
import { createSpy, nsCtx } from './test-helpers.js'

const SAVED_ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CHROXY_CONFIG_DIR', 'CHROXY_GEMINI_BASE_URL', 'GEMINI_API_BASE_URL', 'CHROXY_GEMINI_DEFAULT_MODEL']

// Credential-shaped values are built at run time, never written as one literal.
const fakeKey = (tag) => ['AI', 'za-', tag, '-', 'x'.repeat(8)].join('')

const jsonResponse = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } })

function row(id, extra = {}) {
  return { name: `models/${id}`, displayName: id, inputTokenLimit: 1000, supportedGenerationMethods: ['generateContent'], ...extra }
}

function sseStreamFromChunks(chunks) {
  const encoder = new TextEncoder()
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield encoder.encode(c)
    },
  }
}

describe('gemini-byok wiring (#9418)', () => {
  let saved
  let tmpDir

  beforeEach(() => {
    saved = Object.fromEntries(SAVED_ENV_KEYS.map((k) => [k, process.env[k]]))
    tmpDir = mkdtempSync(join(tmpdir(), 'chroxy-gemini-wiring-'))
    process.env.CHROXY_CONFIG_DIR = tmpDir
    for (const k of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CHROXY_GEMINI_BASE_URL', 'GEMINI_API_BASE_URL', 'CHROXY_GEMINI_DEFAULT_MODEL']) delete process.env[k]
    _resetCredsCacheForTest()
    _resetGeminiModelsCacheForTest()
    _resetProviderRegistryCacheForTests()
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    _resetCredsCacheForTest()
    _resetGeminiModelsCacheForTest()
    _resetProviderRegistryCacheForTests()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('1. the thinking level is reachable through the real set path', () => {
    function makeWs() {
      const messages = []
      return { readyState: 1, send: createSpy((raw) => { messages.push(JSON.parse(raw)) }), _messages: messages }
    }

    function makeCtx(sessions) {
      const broadcasts = []
      return nsCtx({
        send: createSpy((ws, msg) => { ws.send(JSON.stringify(msg)) }),
        broadcast: createSpy(() => {}),
        broadcastToSession: createSpy((sessionId, msg) => { broadcasts.push(msg) }),
        sessionManager: { getSession: createSpy((id) => sessions.get(id)) },
        permissionSessionMap: new Map(),
        permissionAudit: null,
        pendingPermissions: new Map(),
        permissions: null,
        _broadcasts: broadcasts,
      })
    }

    async function push(sessions, level) {
      const ctx = makeCtx(sessions)
      const ws = makeWs()
      await settingsHandlers.set_thinking_level(ws, { id: 'c1', activeSessionId: 's1' }, { level, requestId: `r-${level}` }, ctx)
      return { errors: ws._messages.filter((m) => m.type === 'error'), applied: ctx._broadcasts.map((b) => b.level) }
    }

    function liveEntry(model) {
      const session = new GeminiByokSession({ cwd: tmpDir, model, loadProjectInstructions: false })
      return { session, entry: { session, name: 'S', cwd: tmpDir, provider: 'gemini-byok' }, sessions: new Map() }
    }

    it('advertises the capability, so the set path can reach the provider at all', () => {
      assert.equal(GeminiByokSession.capabilities.thinkingLevel, true)
    })

    it('the gate offers each model its own family levels, from the registry rows', () => {
      const offered = (model) => resolveSessionThinkingLevels({ provider: 'gemini-byok', session: { model } })
      assert.deepEqual(offered('gemini-2.5-pro').levels, ['default', 'low', 'medium', 'high'])
      assert.equal(offered('gemini-2.5-pro').source, 'model')
      // A model with no thinking control offers nothing and has no Claude fallback.
      const legacy = offered('gemini-2.0-flash')
      assert.deepEqual(legacy.levels, [])
      assert.equal(legacy.source, 'none')
    })

    it('a DISCOVERED row carries the roster of its family', async () => {
      const fetchFn = async () => jsonResponse({ models: [row('gemini-3-pro-preview'), row('gemini-3-flash-preview'), row('gemini-1.5-pro')] })
      const updated = await refreshGeminiModels({ providerName: 'gemini-byok', apiKey: fakeKey('disc'), fetchFn, force: true })
      assert.ok(Array.isArray(updated))
      const offered = (model) => resolveSessionThinkingLevels({ provider: 'gemini-byok', session: { model } })
      assert.deepEqual(offered('gemini-3-pro-preview').levels, ['default', 'low', 'high'])
      assert.deepEqual(offered('gemini-3-flash-preview').levels, ['default', 'minimal', 'low', 'medium', 'high'])
      assert.deepEqual(offered('gemini-1.5-pro').levels, [])
    })

    it('Gemini 3.1 Pro offers medium as well; 3 Pro keeps low and high only', () => {
      const levels = (id) => geminiThinkingRoster(id)?.reasoningLevels
      assert.deepEqual(levels('gemini-3-pro-preview'), ['default', 'low', 'high'])
      assert.deepEqual(levels('gemini-3-pro'), ['default', 'low', 'high'])
      assert.deepEqual(levels('gemini-3.1-pro'), ['default', 'low', 'medium', 'high'])
      assert.deepEqual(levels('gemini-3.1-pro-preview'), ['default', 'low', 'medium', 'high'])
      assert.deepEqual(levels('models/gemini-3.2-pro-preview'), ['default', 'low', 'medium', 'high'])
      // Flash is unaffected by the minor version.
      assert.deepEqual(levels('gemini-3.1-flash-preview'), ['default', 'minimal', 'low', 'medium', 'high'])
    })

    it('medium reaches a 3.1 Pro request as thinkingLevel MEDIUM; 3 Pro behaves as before', () => {
      const cfgFor = (model, level) => anthropicRequestToGemini({ model, messages: [{ role: 'user', content: 'hi' }], thinking: { thinkingLevel: level } }).generationConfig.thinkingConfig
      assert.deepEqual(cfgFor('gemini-3.1-pro-preview', 'medium'), { includeThoughts: true, thinkingLevel: 'MEDIUM' })
      assert.deepEqual(cfgFor('gemini-3.1-pro', 'low'), { includeThoughts: true, thinkingLevel: 'LOW' })
      assert.deepEqual(cfgFor('gemini-3-pro-preview', 'high'), { includeThoughts: true, thinkingLevel: 'HIGH' })
      // Unchanged: an unoffered level on 3 Pro is still passed through (the gate, not the translator, refuses it).
      assert.deepEqual(cfgFor('gemini-3-pro-preview', 'medium'), { includeThoughts: true, thinkingLevel: 'MEDIUM' })
    })

    it('the gate offers 3.1 Pro medium from a discovered row', async () => {
      const fetchFn = async () => jsonResponse({ models: [row('gemini-3.1-pro-preview'), row('gemini-3-pro-preview')] })
      await refreshGeminiModels({ providerName: 'gemini-byok', apiKey: fakeKey('three1'), fetchFn, force: true })
      const offered = (model) => resolveSessionThinkingLevels({ provider: 'gemini-byok', session: { model } }).levels
      assert.deepEqual(offered('gemini-3.1-pro-preview'), ['default', 'low', 'medium', 'high'])
      assert.deepEqual(offered('gemini-3-pro-preview'), ['default', 'low', 'high'])
    })

    it('a catalog reloaded from the persisted cache still carries the roster', async () => {
      const fetchFn = async () => jsonResponse({ models: [row('gemini-3.1-pro-preview'), row('gemini-2.5-flash'), row('gemini-2.0-flash')] })
      await refreshGeminiModels({ providerName: 'gemini-byok', apiKey: fakeKey('cache'), fetchFn, force: true })
      // Drop the in-memory registry; the next lookup rebuilds it from the cache file in the temp config dir.
      _resetProviderRegistryCacheForTests()
      const rows = getRegistryForProvider('gemini-byok').getModels()
      const byId = (id) => rows.find((r) => r.fullId === id)
      assert.deepEqual(byId('gemini-3.1-pro-preview')?.reasoningLevels, ['default', 'low', 'medium', 'high'])
      assert.equal(byId('gemini-3.1-pro-preview')?.defaultReasoningLevel, 'default')
      assert.deepEqual(byId('gemini-2.5-flash')?.reasoningLevels, ['default', 'low', 'medium', 'high'])
      assert.equal(byId('gemini-2.0-flash')?.reasoningLevels, undefined)
      assert.deepEqual(resolveSessionThinkingLevels({ provider: 'gemini-byok', session: { model: 'gemini-3.1-pro-preview' } }).levels, ['default', 'low', 'medium', 'high'])
    })

    it('set_thinking_level applies an offered level to a real session, replays it, and reaches the request', async () => {
      const { session, entry, sessions } = liveEntry('gemini-2.5-pro')
      sessions.set('s1', entry)
      try {
        const high = await push(sessions, 'high')
        assert.deepEqual(high.errors, [])
        assert.deepEqual(high.applied, ['high'])
        assert.equal(session.thinkingLevel, 'high')
        // The frame ws-history replays on reconnect is built from the same getter.
        assert.equal(buildThinkingLevelChanged(session).level, 'high')
        const cfg = anthropicRequestToGemini({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }], ...session._buildStreamParams({}) }).generationConfig.thinkingConfig
        assert.deepEqual(cfg, { includeThoughts: true, thinkingBudget: 24576 })

        // `default` clears the override.
        const cleared = await push(sessions, 'default')
        assert.deepEqual(cleared.errors, [])
        assert.equal(session.thinkingLevel, null)
        assert.equal(buildThinkingLevelChanged(session).level, 'default')

        // A level this model does not offer is refused, not sent.
        const bad = await push(sessions, 'minimal')
        assert.equal(bad.applied.length, 0)
        assert.equal(bad.errors[0]?.code, 'THINKING_LEVEL_NOT_APPLIED')
        assert.equal(session.thinkingLevel, null)
      } finally {
        session.destroy()
      }
    })

    it('a model with no thinking control refuses every level', async () => {
      const { session, entry, sessions } = liveEntry('gemini-2.0-flash')
      sessions.set('s1', entry)
      try {
        const res = await push(sessions, 'low')
        assert.equal(res.applied.length, 0)
        assert.equal(res.errors[0]?.code, 'THINKING_LEVEL_NOT_APPLIED')
        assert.equal(session.thinkingLevel, null)
      } finally {
        session.destroy()
      }
    })

    it('every level a family offers maps to a request that family accepts', () => {
      const cfgFor = (model, level) => anthropicRequestToGemini({ model, messages: [{ role: 'user', content: 'hi' }], thinking: { thinkingLevel: level } }).generationConfig.thinkingConfig
      for (const level of geminiThinkingRoster('gemini-2.5-flash').reasoningLevels.filter((l) => l !== 'default')) {
        const cfg = cfgFor('gemini-2.5-flash', level)
        assert.ok(Number.isInteger(cfg.thinkingBudget) && cfg.thinkingBudget > 0, `2.5 ${level} must be a positive integer budget`)
        assert.equal(cfg.thinkingLevel, undefined, '2.5 rejects thinkingLevel')
      }
      for (const model of ['gemini-3-pro-preview', 'gemini-3-flash-preview']) {
        for (const level of geminiThinkingRoster(model).reasoningLevels.filter((l) => l !== 'default')) {
          const cfg = cfgFor(model, level)
          assert.equal(cfg.thinkingLevel, level.toUpperCase())
          assert.equal(cfg.thinkingBudget, undefined, 'Gemini 3+ takes a level, not a budget')
        }
      }
    })

    it('"disabled" never sends a thinking budget to a model that rejects one', () => {
      const cfgFor = (model) => anthropicRequestToGemini({ model, messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'disabled' } }).generationConfig?.thinkingConfig
      assert.deepEqual(cfgFor('gemini-2.5-flash'), { thinkingBudget: 0 })
      assert.equal(cfgFor('gemini-2.5-pro'), undefined, '2.5 Pro cannot turn thinking off')
      assert.equal(cfgFor('gemini-3-pro-preview'), undefined)
      assert.equal(cfgFor('models/gemini-4-neon'), undefined)
      assert.deepEqual(cfgFor('gemini-3-flash-preview'), { thinkingLevel: 'MINIMAL' })
      assert.equal(cfgFor('gemini-2.0-flash'), undefined)
    })
  })

  describe('2. explicit connections use the provider credential resolver', () => {
    function connectionFor() {
      const reg = new AgentConnectionRegistry({
        definitions: [{ id: 'g-api', label: 'Gemini API', runtime: 'gemini-byok', authRoute: 'api' }],
        getProvider,
      })
      return reg.list()[0]
    }

    function writeStore(obj) {
      const p = join(tmpDir, 'credentials.json')
      writeFileSync(p, JSON.stringify(obj), { mode: 0o600 })
      chmodSync(p, 0o600)
    }

    it('GOOGLE_API_KEY alone makes the connection ready', () => {
      process.env.GOOGLE_API_KEY = fakeKey('google')
      assert.equal(connectionFor().readiness.state, 'ready')
    })

    it('the stored GEMINI_API_KEY alone makes the connection ready', () => {
      writeStore({ GEMINI_API_KEY: fakeKey('stored') })
      assert.equal(connectionFor().readiness.state, 'ready')
    })

    it('the legacy stored geminiApiKey alone makes the connection ready', () => {
      writeStore({ geminiApiKey: fakeKey('legacy') })
      assert.equal(connectionFor().readiness.state, 'ready')
    })

    it('no key anywhere is still API_CREDENTIAL_MISSING', () => {
      const r = connectionFor().readiness
      assert.equal(r.state, 'blocked')
      assert.equal(r.reasonCode, 'API_CREDENTIAL_MISSING')
    })

    it('uses the same precedence as a session: GEMINI_API_KEY over GOOGLE_API_KEY', () => {
      const gemini = fakeKey('first')
      process.env.GEMINI_API_KEY = gemini
      process.env.GOOGLE_API_KEY = fakeKey('second')
      const r = GeminiByokSession.resolveAgentConnectionCredential()
      assert.equal(r.value === gemini, true)
      assert.equal(r.source, 'env')
    })

    it('resolveAuth names where a stored key came from, and never the key', () => {
      const stored = fakeKey('authstore')
      writeStore({ GEMINI_API_KEY: stored })
      const viaStore = GeminiByokSession.resolveAuth(process.env, {})
      assert.equal(viaStore.ready, true)
      assert.equal(viaStore.envVar, null, 'no env var supplied this key')
      assert.ok(/credential store/.test(viaStore.detail), 'detail names the store')
      assert.equal(JSON.stringify(viaStore).includes(stored), false, 'the key is never reported')

      writeStore({ geminiApiKey: fakeKey('authlegacy') })
      _resetCredsCacheForTest()
      const viaLegacy = GeminiByokSession.resolveAuth(process.env, {})
      assert.equal(viaLegacy.envVar, null)
      assert.ok(/legacy geminiApiKey/.test(viaLegacy.detail), 'detail names the legacy field')

      process.env.GOOGLE_API_KEY = fakeKey('authenv')
      const viaEnv = GeminiByokSession.resolveAuth(process.env, {})
      assert.equal(viaEnv.envVar, 'GOOGLE_API_KEY')
    })
  })

  describe('3. model discovery is bounded before anything is built or persisted', () => {
    function countingBody(chunks) {
      const state = { pulled: 0, cancelled: false }
      let i = 0
      const body = new ReadableStream({
        pull(controller) {
          if (i < chunks.length) { state.pulled++; controller.enqueue(chunks[i++]) } else controller.close()
        },
        cancel() { state.cancelled = true },
      })
      return { state, response: new Response(body, { status: 200 }) }
    }

    it('stops reading an oversize page and cancels it, persisting nothing', async () => {
      const chunk = new Uint8Array(1024 * 1024).fill(0x20)
      const { state, response } = countingBody(Array.from({ length: 40 }, () => chunk))
      const fetchFn = async () => response
      const out = await refreshGeminiModels({ providerName: 'gemini-byok', apiKey: fakeKey('big'), fetchFn, force: true })
      assert.equal(out, null)
      assert.equal(state.cancelled, true, 'the reader was cancelled')
      assert.ok(state.pulled < 10, `only a few chunks may be read, read ${state.pulled}`)
    })

    it('a response with no readable body is refused, not read unbounded', async () => {
      const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ models: [row('gemini-2.5-pro')] }) })
      assert.equal(await fetchGeminiModels({ apiKey: fakeKey('nobody'), fetchFn }), null)
    })

    it('retains at most 500 rows across pages and stops paginating once full', async () => {
      let calls = 0
      const page = (start) => ({ models: Array.from({ length: 400 }, (_, i) => row(`gemini-x-${start + i}`)), nextPageToken: `t${start}` })
      const fetchFn = async () => { calls++; return jsonResponse(page(calls * 1000)) }
      const rows = await fetchGeminiModels({ apiKey: fakeKey('rows'), fetchFn })
      assert.equal(rows.length, 500)
      assert.equal(calls, 2, 'no third page once 500 rows are held')
    })

    const idPage = (from, to, token) => ({ models: Array.from({ length: to - from }, (_, i) => row(`gemini-p-${from + i}`)), ...(token ? { nextPageToken: token } : {}) })
    const pagedFetch = (pages) => {
      let n = 0
      return { fetchFn: async () => jsonResponse(pages[Math.min(n++, pages.length - 1)]), calls: () => n }
    }

    it('overlapping pages are deduped BEFORE the 500 allowance: 500 distinct ids are all kept', async () => {
      const { fetchFn } = pagedFetch([idPage(0, 200, 'a'), idPage(100, 300, 'b'), idPage(200, 500)])
      const rows = await fetchGeminiModels({ apiKey: fakeKey('dedupe'), fetchFn })
      assert.equal(rows.length, 500)
      assert.equal(new Set(rows.map((r) => r.id)).size, 500)
      assert.equal(rows[499].id, 'gemini-p-499')
    })

    it('more than 500 distinct ids over overlapping pages keeps exactly the first 500, in first-seen order', async () => {
      const { fetchFn, calls } = pagedFetch([idPage(0, 200, 'a'), idPage(100, 400, 'b'), idPage(300, 700, 'c'), idPage(700, 900)])
      const rows = await fetchGeminiModels({ apiKey: fakeKey('overflow'), fetchFn })
      assert.equal(rows.length, 500)
      assert.deepEqual(rows.map((r) => r.id), Array.from({ length: 500 }, (_, i) => `gemini-p-${i}`))
      assert.equal(calls(), 3, 'no fourth page once 500 are held')
    })

    it('a single page of 10,000 rows yields 500, and the persisted catalog is bounded too', async () => {
      const fetchFn = async () => jsonResponse({ models: Array.from({ length: 10_000 }, (_, i) => row(`gemini-y-${i}`)) })
      const out = await refreshGeminiModels({ providerName: 'gemini-byok', apiKey: fakeKey('many'), fetchFn, force: true })
      assert.equal(out.length <= 500, true)
      assert.equal(getRegistryForProvider('gemini-byok').getModels().length <= 500, true)
    })

    it('drops a row whose id is too long, and falls back to the id for a too-long label', async () => {
      const long = 'g'.repeat(GEMINI_MODELS_LIMITS.maxIdChars + 1)
      const fetchFn = async () => jsonResponse({
        models: [
          row(long),
          row('gemini-ok', { displayName: 'L'.repeat(GEMINI_MODELS_LIMITS.maxLabelChars + 1) }),
          row('gemini-fine', { displayName: 'Fine' }),
        ],
      })
      const rows = await fetchGeminiModels({ apiKey: fakeKey('len'), fetchFn })
      assert.deepEqual(rows.map((r) => r.id), ['gemini-ok', 'gemini-fine'])
      assert.equal(rows[0].label, 'gemini-ok')
      assert.equal(rows[1].label, 'Fine')
    })

    it('does not follow a page token longer than the cap', async () => {
      let calls = 0
      const fetchFn = async () => { calls++; return jsonResponse({ models: [row('gemini-one')], nextPageToken: 't'.repeat(GEMINI_MODELS_LIMITS.maxPageTokenChars + 1) }) }
      const rows = await fetchGeminiModels({ apiKey: fakeKey('tok'), fetchFn })
      assert.equal(rows.length, 1)
      assert.equal(calls, 1)
    })

    it('a 10 MB page of long labels is refused by the byte cap', async () => {
      const fetchFn = async () => jsonResponse({ models: Array.from({ length: 10_000 }, (_, i) => row(`gemini-z-${i}`, { displayName: 'q'.repeat(1000) })) })
      assert.equal(await fetchGeminiModels({ apiKey: fakeKey('fat'), fetchFn }), null)
    })
  })

  describe('4. endpoint posture', () => {
    it('plain http is accepted for loopback hosts only', () => {
      for (const ok of ['http://localhost:8080/v1beta', 'http://127.0.0.1:9/v1beta', 'http://[::1]:9/v1beta', 'https://example.com/v1beta']) {
        assert.equal(normalizeGeminiBaseUrl(ok), ok)
      }
      for (const bad of ['http://example.com/v1beta', 'http://localhost.example.com/v1beta', 'http://10.0.0.5/v1beta', 'http://127.0.0.1.example.com/v1beta']) {
        assert.throws(() => normalizeGeminiBaseUrl(bad), /https unless it points at a loopback host/, bad)
      }
      assert.throws(() => resolveGeminiApiBaseUrl({ CHROXY_GEMINI_BASE_URL: 'http://example.com/v1beta' }), /loopback/)
    })

    it('a non-loopback http base never reaches fetch', async () => {
      let calls = 0
      const fetchFn = async () => { calls++; return jsonResponse({ models: [row('gemini-2.5-pro')] }) }
      assert.equal(await fetchGeminiModels({ apiKey: fakeKey('http'), baseUrl: 'http://example.com/v1beta', fetchFn }), null)
      assert.equal(calls, 0)
    })

    it('neither request follows redirects', async () => {
      let modelsInit = null
      await fetchGeminiModels({ apiKey: fakeKey('redir'), fetchFn: async (_u, init) => { modelsInit = init; return jsonResponse({ models: [row('gemini-2.5-pro')] }) } })
      assert.equal(modelsInit.redirect, 'error')

      let genInit = null
      const client = createAnthropicGeminiShimClient({
        apiKey: fakeKey('gen'),
        fetchFn: async (_u, init) => {
          genInit = init
          return { ok: true, status: 200, body: sseStreamFromChunks(['data: {"candidates":[{"content":{"role":"model","parts":[{"text":"x"}]},"finishReason":"STOP"}]}\n\n']) }
        },
      })
      const stream = client.messages.stream({ model: 'gemini-2.5-pro', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] })
      await stream.finalMessage()
      assert.equal(genInit.redirect, 'error')
    })
  })

  describe('5. usage', () => {
    it('counts tool-use prompt tokens as input', () => {
      const u = mapGeminiUsage({ promptTokenCount: 100, cachedContentTokenCount: 40, toolUsePromptTokenCount: 25, candidatesTokenCount: 5, thoughtsTokenCount: 3 })
      assert.equal(u.input_tokens, 85)
      assert.equal(u.cache_read_input_tokens, 40)
      assert.equal(u.output_tokens, 8)
      assert.equal(mapGeminiUsage({ promptTokenCount: 100 }).input_tokens, 100)
    })
  })

  describe('6. a Gemini tool call reaches the PermissionManager outside auto mode', () => {
    async function runOneToolCall({ permissionMode, call }) {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-gemini-perm-')))
      let turn = 0
      const fetchFn = async () => {
        turn++
        const chunks = turn === 1
          ? [`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'call-1', name: call.name, args: call.args(workDir) } }] }, finishReason: 'STOP' }] })}\n\n`]
          : ['data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n']
        return { ok: true, status: 200, body: sseStreamFromChunks(chunks) }
      }
      const session = new GeminiByokSession({ cwd: workDir, model: 'gemini-2.5-pro', permissionMode, loadProjectInstructions: false })
      session._client = createAnthropicGeminiShimClient({ apiKey: fakeKey('perm'), fetchFn })
      const requests = []
      session._permissions.on('permission_request', (d) => {
        requests.push(d)
        session._permissions.respondToPermission(d.requestId, 'deny')
      })
      try {
        await session.start()
        await session.sendMessage('go')
        return { requests, workDir }
      } finally {
        session.destroy()
      }
    }

    it('approve mode: a Write is raised as a permission request and, once denied, does not run', async () => {
      const { requests, workDir } = await runOneToolCall({
        permissionMode: 'approve',
        call: { name: 'Write', args: (dir) => ({ file_path: join(dir, 'out.txt'), content: 'data' }) },
      })
      try {
        assert.equal(requests.length, 1)
        assert.equal(requests[0].tool, 'Write')
        assert.equal(requests[0].floored, false)
        assert.equal(existsSync(join(workDir, 'out.txt')), false, 'a denied Write must not touch the disk')
      } finally {
        rmSync(workDir, { recursive: true, force: true })
      }
    })

    it('acceptEdits mode: a Bash call still prompts', async () => {
      const { requests, workDir } = await runOneToolCall({
        permissionMode: 'acceptEdits',
        call: { name: 'Bash', args: () => ({ command: 'echo hi' }) },
      })
      try {
        assert.equal(requests.length, 1)
        assert.equal(requests[0].tool, 'Bash')
      } finally {
        rmSync(workDir, { recursive: true, force: true })
      }
    })
  })
})
