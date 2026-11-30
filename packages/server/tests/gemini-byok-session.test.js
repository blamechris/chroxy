import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { GeminiByokSession } from '../src/gemini-byok-session.js'
import { resolveGeminiApiKey } from '../src/gemini-credentials.js'
import {
  parseGeminiModelsResponse,
  refreshGeminiModels,
  resolveGeminiApiBaseUrl,
  _resetGeminiModelsCacheForTest,
} from '../src/gemini-models.js'
import { createAnthropicGeminiShimClient } from '../src/anthropic-gemini-shim.js'
import { getProvider, listProviders, _resetCredsCacheForTest } from '../src/providers.js'
import { getRegistryForProvider, computePromptCostUsd, _resetProviderRegistryCacheForTests } from '../src/models.js'
import { AgentConnectionRegistry } from '../src/agent-connections.js'

const SAVED_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'CHROXY_CONFIG_DIR',
  'CHROXY_GEMINI_BASE_URL',
  'GEMINI_API_BASE_URL',
  'CHROXY_GEMINI_DEFAULT_MODEL',
]

function snapshotEnv() {
  return Object.fromEntries(SAVED_ENV_KEYS.map((k) => [k, process.env[k]]))
}

function restoreEnv(snap) {
  for (const [k, v] of Object.entries(snap)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

// Credential-shaped fixtures are assembled at run time, never written as one literal.
const fakeKey = (tag) => ['AI', 'za-', tag].join('')

// A real fetch Response: the models reader needs a body it can read through a reader.
const jsonResponse = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } })

function sseStreamFromChunks(chunks) {
  const encoder = new TextEncoder()
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield encoder.encode(c)
    },
  }
}

describe('GeminiByokSession (gemini-byok)', () => {
  let savedEnv
  let tmpDir

  beforeEach(() => {
    savedEnv = snapshotEnv()
    tmpDir = mkdtempSync(join(tmpdir(), 'chroxy-gemini-byok-test-'))
    process.env.CHROXY_CONFIG_DIR = tmpDir
    delete process.env.GEMINI_API_KEY
    delete process.env.GOOGLE_API_KEY
    delete process.env.CHROXY_GEMINI_BASE_URL
    delete process.env.GEMINI_API_BASE_URL
    delete process.env.CHROXY_GEMINI_DEFAULT_MODEL
    _resetCredsCacheForTest()
    _resetGeminiModelsCacheForTest()
    _resetProviderRegistryCacheForTests()
  })

  afterEach(() => {
    restoreEnv(savedEnv)
    _resetCredsCacheForTest()
    _resetGeminiModelsCacheForTest()
    _resetProviderRegistryCacheForTests()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('provider registration and static metadata', () => {
    it('is registered in providers.js with expected capabilities and non-Claude identity', () => {
      assert.equal(getProvider('gemini-byok'), GeminiByokSession)
      assert.equal(GeminiByokSession.claudeFamily, false)
      assert.equal(GeminiByokSession.dataDir, null)
      assert.equal(GeminiByokSession.displayLabel, 'Google Gemini (API key)')
      assert.deepEqual(GeminiByokSession.agentConnectionRoutes, ['api'])
      assert.equal(GeminiByokSession.agentConnectionCredentialKey, 'GEMINI_API_KEY')

      const caps = GeminiByokSession.capabilities
      assert.equal(caps.permissions, true)
      assert.equal(caps.inProcessPermissions, true)
      assert.equal(caps.permissionFloor, true)
      assert.equal(caps.modelSwitch, true)
      assert.equal(caps.permissionModeSwitch, true)
      assert.equal(caps.thinkingLevel, true)
      assert.equal(caps.streaming, true)
    })

    it('accepts arbitrary Gemini model ids (e.g. gemini-4-neon) without fabricating context windows', () => {
      assert.equal(GeminiByokSession.getAllowedModels(), null)
      const neon = GeminiByokSession.getModelMetadata('gemini-4-neon')
      assert.deepEqual(neon, {
        id: 'gemini-4-neon',
        label: 'gemini-4-neon',
        fullId: 'gemini-4-neon',
        contextWindow: null,
        reasoningLevels: ['default', 'low', 'high'],
        defaultReasoningLevel: 'default',
      })

      const pro = GeminiByokSession.getModelMetadata('gemini-2.5-pro')
      assert.equal(pro.contextWindow, 1_048_576)
    })
  })

  describe('credential resolution and auth state', () => {
    it('resolves GEMINI_API_KEY over GOOGLE_API_KEY over credentials.json', () => {
      const credPath = join(tmpDir, 'credentials.json')
      writeFileSync(credPath, JSON.stringify({ geminiApiKey: 'file-key' }), { mode: 0o600 })
      chmodSync(credPath, 0o600)

      assert.equal(resolveGeminiApiKey().key, 'file-key')
      assert.equal(resolveGeminiApiKey().source, 'file')

      process.env.GOOGLE_API_KEY = 'google-env-key'
      assert.equal(resolveGeminiApiKey().key, 'google-env-key')
      assert.equal(resolveGeminiApiKey().envVar, 'GOOGLE_API_KEY')

      process.env.GEMINI_API_KEY = 'gemini-env-key'
      assert.equal(resolveGeminiApiKey().key, 'gemini-env-key')
      assert.equal(resolveGeminiApiKey().envVar, 'GEMINI_API_KEY')

      // Custom env parameter does NOT leak ambient process.env.GEMINI_API_KEY
      const isolated = resolveGeminiApiKey({ GOOGLE_API_KEY: 'custom-google-only' })
      assert.equal(isolated.key, 'custom-google-only')
      assert.equal(isolated.envVar, 'GOOGLE_API_KEY')
    })

    it('invalidates resolveAuth cache when switching between GEMINI_API_KEY and GOOGLE_API_KEY with same value', () => {
      process.env.GEMINI_API_KEY = 'same-key-value'
      _resetCredsCacheForTest()
      const first = listProviders().find((p) => p.name === 'gemini-byok').auth
      assert.equal(first.envVar, 'GEMINI_API_KEY')

      delete process.env.GEMINI_API_KEY
      process.env.GOOGLE_API_KEY = 'same-key-value'
      const second = listProviders().find((p) => p.name === 'gemini-byok').auth
      assert.equal(second.envVar, 'GOOGLE_API_KEY')
    })

    it('reads canonical GEMINI_API_KEY stored in credentials.json', () => {
      const credPath = join(tmpDir, 'credentials.json')
      writeFileSync(credPath, JSON.stringify({ GEMINI_API_KEY: 'store-key' }), { mode: 0o600 })
      chmodSync(credPath, 0o600)

      const resolved = resolveGeminiApiKey()
      assert.equal(resolved.key, 'store-key')
      assert.equal(resolved.source, 'store')
    })

    it('surfaces ready=false when no credentials exist and ready=true with GEMINI_API_KEY', () => {
      const unready = listProviders().find((p) => p.name === 'gemini-byok')
      assert.ok(unready)
      assert.equal(unready.auth.ready, false)

      process.env.GEMINI_API_KEY = fakeKey('live-test')
      _resetCredsCacheForTest()
      const ready = listProviders().find((p) => p.name === 'gemini-byok')
      assert.equal(ready.auth.ready, true)
      assert.equal(ready.auth.envVar, 'GEMINI_API_KEY')
    })

    it('integrates with AgentConnectionRegistry api route isolation', () => {
      process.env.GEMINI_API_KEY = fakeKey('route-key')
      const reg = new AgentConnectionRegistry({
        definitions: [{
          id: 'gemini-api-main',
          label: 'Gemini API',
          runtime: 'gemini-byok',
          authRoute: 'api',
        }],
        getProvider,
      })
      const resolved = reg.resolve('gemini-api-main', { provider: 'gemini-byok', model: 'gemini-4-neon' })
      assert.equal(resolved.descriptor.readiness.state, 'ready')
      assert.equal(resolved.descriptor.authentication.observed, 'api-key')
    })
  })

  describe('model discovery (/v1beta/models)', () => {
    it('filters to generateContent models and preserves real inputTokenLimit', () => {
      const parsed = parseGeminiModelsResponse({
        models: [
          {
            name: 'models/gemini-4-neon',
            displayName: 'Gemini 4 Neon',
            inputTokenLimit: 2_000_000,
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            thinking: true,
          },
          {
            name: 'models/text-embedding-004',
            displayName: 'Text Embedding',
            inputTokenLimit: 2048,
            supportedGenerationMethods: ['embedContent'],
          },
        ],
      })

      assert.equal(parsed.length, 1)
      assert.equal(parsed[0].id, 'gemini-4-neon')
      assert.equal(parsed[0].label, 'Gemini 4 Neon')
      assert.equal(parsed[0].contextWindow, 2_000_000)
    })

    it('populates the gemini-byok registry via refreshGeminiModels and caches per TTL', async () => {
      let calls = 0
      const fetchFn = async () => {
        calls++
        return jsonResponse({
          models: [
            {
              name: 'models/gemini-4-neon',
              displayName: 'Gemini 4 Neon',
              inputTokenLimit: 2_000_000,
              supportedGenerationMethods: ['generateContent'],
              thinking: true,
            },
          ],
        })
      }

      const first = await refreshGeminiModels({
        providerName: 'gemini-byok',
        apiKey: fakeKey('test'),
        fetchFn,
      })
      assert.ok(Array.isArray(first))
      assert.equal(first[0].fullId, 'gemini-4-neon')
      assert.equal(first[0].contextWindow, 2_000_000)
      assert.equal(getRegistryForProvider('gemini-byok').getModels()[0].fullId, 'gemini-4-neon')

      // Second call within TTL is cached (no extra HTTP request).
      const second = await refreshGeminiModels({
        providerName: 'gemini-byok',
        apiKey: fakeKey('test'),
        fetchFn,
      })
      assert.equal(second, null)
      assert.equal(calls, 1)
    })

    it('does not latch negative TTL cache when unauthenticated and follows pagination', async () => {
      let calls = 0
      const fetchFn = async (url) => {
        calls++
        if (!url.includes('pageToken=')) {
          return jsonResponse({
            models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', inputTokenLimit: 1_048_576, supportedGenerationMethods: ['generateContent'] }],
            nextPageToken: 'page-2',
          })
        }
        return jsonResponse({
          models: [{ name: 'models/gemini-4-neon', displayName: 'Gemini 4 Neon', inputTokenLimit: 2_000_000, supportedGenerationMethods: ['generateContent'] }],
        })
      }

      // Unauthenticated call returns null without latching TTL
      const unauth = await refreshGeminiModels({ providerName: 'gemini-byok', env: {}, fetchFn })
      assert.equal(unauth, null)
      assert.equal(calls, 0)

      // Immediate authenticated call succeeds and fetches both pages
      const authed = await refreshGeminiModels({ providerName: 'gemini-byok', apiKey: fakeKey('new'), fetchFn })
      assert.equal(calls, 2)
      assert.deepEqual(authed.map((m) => m.fullId).sort(), ['gemini-2.5-pro', 'gemini-4-neon'])
    })

    it('resolves base URL overrides', () => {
      assert.equal(resolveGeminiApiBaseUrl({}), 'https://generativelanguage.googleapis.com/v1beta')
      assert.equal(resolveGeminiApiBaseUrl({ GEMINI_API_BASE_URL: 'https://proxy.example/v1beta/' }), 'https://proxy.example/v1beta')
      assert.equal(
        resolveGeminiApiBaseUrl({
          GEMINI_API_BASE_URL: 'https://proxy.example/v1beta',
          CHROXY_GEMINI_BASE_URL: 'https://override.example/v1beta/',
        }),
        'https://override.example/v1beta',
      )
    })
  })

  describe('end-to-end session turn, thinkingLevel, and multi-turn thoughtSignature round-trip', () => {
    it('streams thinking + text + tool loop while preserving thoughtSignature and pricing honestly', async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-gemini-cwd-')))
      const sampleFile = join(workDir, 'hello.txt')
      writeFileSync(sampleFile, 'hello from neon workspace')

      const capturedBodies = []
      let turnCall = 0
      const fetchFn = async (_url, init) => {
        capturedBodies.push(JSON.parse(init.body))
        turnCall++
        if (turnCall === 1) {
          return {
            ok: true,
            status: 200,
            body: sseStreamFromChunks([
              'data: {"responseId":"r1","modelVersion":"gemini-4-neon","candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"Need to read hello.txt","thoughtSignature":"sig-round-1-think"}]}}]}\n\n',
              'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"id":"call-read-1","name":"Read","args":{"file_path":"hello.txt"}},"thoughtSignature":"sig-round-1-tool"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":20,"thoughtsTokenCount":30}}\n\n',
            ]),
          }
        }
        return {
          ok: true,
          status: 200,
          body: sseStreamFromChunks([
            'data: {"responseId":"r2","modelVersion":"gemini-4-neon","candidates":[{"content":{"role":"model","parts":[{"text":"File says: hello from neon workspace"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":160,"cachedContentTokenCount":40,"candidatesTokenCount":15}}\n\n',
          ]),
        }
      }

      const session = new GeminiByokSession({
        cwd: workDir,
        model: 'gemini-4-neon',
        permissionMode: 'auto',
        thinkingLevel: 'high',
        loadProjectInstructions: false,
      })
      session._client = createAnthropicGeminiShimClient({ apiKey: fakeKey('test'), fetchFn })

      const events = []
      session.on('stream_start', (d) => events.push({ type: 'stream_start', ...d }))
      session.on('stream_delta', (d) => events.push({ type: 'stream_delta', ...d }))
      session.on('stream_end', (d) => events.push({ type: 'stream_end', ...d }))
      session.on('tool_start', (d) => events.push({ type: 'tool_start', ...d }))
      session.on('tool_result', (d) => events.push({ type: 'tool_result', ...d }))
      session.on('result', (d) => events.push({ type: 'result', ...d }))

      try {
        await session.start()
        await session.sendMessage('Read hello.txt')

        assert.equal(capturedBodies.length, 2)
        // Round 1 carried thinkingLevel=HIGH from session.thinkingLevel
        assert.deepEqual(capturedBodies[0].generationConfig.thinkingConfig, {
          includeThoughts: true,
          thinkingLevel: 'HIGH',
        })
        // Round 2 preserved thoughtSignature from round 1's thinking + functionCall parts
        const modelTurn = capturedBodies[1].contents.find((c) => c.role === 'model')
        assert.ok(modelTurn)
        assert.equal(modelTurn.parts[0].thoughtSignature, 'sig-round-1-think')
        assert.equal(modelTurn.parts[1].thoughtSignature, 'sig-round-1-tool')

        // Live thinking bubble + tool events + assistant text emitted
        assert.ok(events.some((e) => e.type === 'stream_delta' && e.thinking === true && e.delta.includes('Need to read')))
        assert.ok(events.some((e) => e.type === 'tool_start' && e.tool === 'Read'))
        assert.ok(events.some((e) => e.type === 'tool_result' && String(e.result).includes('hello from neon workspace')))
        assert.ok(events.some((e) => e.type === 'stream_delta' && !e.thinking && e.delta.includes('hello from neon workspace')))

        // Unknown preview model reports honest null cost (never fabricated 0)
        const resultEv = events.find((e) => e.type === 'result')
        assert.ok(resultEv)
        assert.equal(resultEv.cost, null)

        // Known GA model computes real USD pricing (base tier ≤200k and long-context >200k)
        const proRates = session._getPricing('gemini-2.5-pro')
        assert.ok(proRates)
        const baseCost = computePromptCostUsd({ input_tokens: 100_000, output_tokens: 100_000 }, proRates)
        assert.equal(baseCost, 1.125)
        const longCtxCost = computePromptCostUsd({ input_tokens: 1_000_000, output_tokens: 1_000_000 }, proRates)
        assert.equal(longCtxCost, 17.5)

        // setThinkingLevel updates subsequent turns and resets on model switch
        session.setThinkingLevel('low')
        assert.equal(session.thinkingLevel, 'low')
        assert.deepEqual(session._buildStreamParams({ model: 'gemini-4-neon' }).thinking, { thinkingLevel: 'low' })

        const levelChanges = []
        session.on('thinking_level_changed', (ev) => levelChanges.push(ev))
        session.setModel('gemini-2.0-flash')
        assert.equal(session.thinkingLevel, null)
        assert.deepEqual(levelChanges, [{ level: null }])
      } finally {
        session.destroy()
        rmSync(workDir, { recursive: true, force: true })
      }
    })
  })
})
