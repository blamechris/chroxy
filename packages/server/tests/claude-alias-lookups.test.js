import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  resolveClaudeAliasTarget,
  resolveBilledModelId,
  resolvePricingKey,
  resolveClaudeContextWindow,
  CLAUDE_FALLBACK_MODELS,
} from '../src/claude-model-catalog.js'
import { getModelPricing, createModelsRegistry, computePromptCostUsd } from '../src/models.js'
import { createAnthropicCompatibleSessionClass } from '../src/anthropic-compatible-session.js'
import { ClaudeByokSession } from '../src/byok-session.js'

/**
 * #8701 — PRICING lookups keyed on a bare Claude alias NAME (`opus`) follow the
 * newest generation of the family, and a BYOK turn on an alias is priced as the
 * model the response reported. Context windows and the picker are NOT touched:
 * the alias ROW (the id a roster chip, a saved session and a BYOK request carry)
 * stays pinned (#8585), and the window and roster assertions below are the values
 * `main` produced before this change.
 *
 * Expected values are hand-written from the published rates the catalog rows
 * carry (Opus 5.6 and 5.5: $4 in / $20 out; Opus 4.8: $5 in / $25 out), never computed
 * by the code under test.
 */

describe('#8701 alias names resolve to the newest generation', () => {
  it('prices the alias name as the newest generation, not the pinned row head', () => {
    assert.equal(resolvePricingKey('opus'), 'claude-opus-5-6')
    assert.equal(resolvePricingKey('sonnet'), 'claude-sonnet-5-5')
    assert.equal(resolvePricingKey('fable'), 'claude-fable-5-1')
    assert.equal(resolvePricingKey('haiku'), 'claude-haiku-5-5')
    assert.equal(resolvePricingKey('opus[1m]'), 'claude-opus-5-6[1m]')
    const opus = getModelPricing('opus')
    assert.equal(opus.input, 4)
    assert.equal(opus.output, 20)
  })

  it('a pinned full id still prices as itself', () => {
    assert.equal(resolvePricingKey('claude-opus-4-8'), 'claude-opus-4-8')
    assert.equal(getModelPricing('claude-opus-4-8').output, 25)
  })

  it('context windows for alias names are exactly what they were before #8701', () => {
    // Hand-written from the pre-change function: a bare alias does not take its window from
    // its pricing target.
    assert.equal(resolveClaudeContextWindow('opus'), 200_000)
    assert.equal(resolveClaudeContextWindow('sonnet'), 200_000)
    assert.equal(resolveClaudeContextWindow('haiku'), 200_000)
    assert.equal(resolveClaudeContextWindow('fable'), 200_000)
    assert.equal(resolveClaudeContextWindow('opus[1m]'), 1_000_000)
  })

  it('an SDK roster of alias entries produces exactly the rows and windows it did before #8701', () => {
    const registry = createModelsRegistry({ overlay: new Map() })
    const rows = registry.updateModels([
      { value: 'default', displayName: 'Default' },
      { value: 'opus', displayName: 'Opus' },
      { value: 'sonnet', displayName: 'Sonnet' },
      { value: 'haiku', displayName: 'Haiku' },
    ])
    // Hand-written from the pre-change roster. No opus[1m] / sonnet[1m] /
    // haiku[1m] chips: the alias rows are 200k, so nothing synthesises them.
    assert.deepEqual(rows.map(m => [m.id, m.fullId, m.contextWindow]), [
      ['default', 'default', 200_000],
      ['opus', 'opus', 200_000],
      ['sonnet', 'sonnet', 200_000],
      ['haiku', 'haiku', 200_000],
      ['sonnet-4-6', 'claude-sonnet-4-6', 200_000],
      ['opus-4-8', 'claude-opus-4-8', 1_000_000],
      ['fable-5', 'claude-fable-5', 1_000_000],
      ['haiku-4-5', 'claude-haiku-4-5', 200_000],
      ['sonnet-5-5', 'claude-sonnet-5-5', 1_000_000],
      ['opus-5-5', 'claude-opus-5-5', 1_000_000],
      ['opus-5-6', 'claude-opus-5-6', 1_000_000],
      ['fable-5-1', 'claude-fable-5-1', 1_000_000],
      ['haiku-5-5', 'claude-haiku-5-5', 1_000_000],
      ['opus-4-8[1m]', 'claude-opus-4-8[1m]', 1_000_000],
      ['fable-5[1m]', 'claude-fable-5[1m]', 1_000_000],
      ['sonnet-5-5[1m]', 'claude-sonnet-5-5[1m]', 1_000_000],
      ['opus-5-5[1m]', 'claude-opus-5-5[1m]', 1_000_000],
      ['opus-5-6[1m]', 'claude-opus-5-6[1m]', 1_000_000],
      ['fable-5-1[1m]', 'claude-fable-5-1[1m]', 1_000_000],
      ['haiku-5-5[1m]', 'claude-haiku-5-5[1m]', 1_000_000],
    ])
  })

  it('an alias whose newest generation has no pricing entry keeps the pinned row rates', async () => {
    // Fixture: the real catalog source with one extra, UNPRICED newest opus row,
    // loaded from a temp file. The catalog is a leaf module, so it loads anywhere.
    const here = dirname(fileURLToPath(import.meta.url))
    const src = readFileSync(join(here, '../src/claude-model-catalog.js'), 'utf8')
    const marker = "  Object.freeze({\n    shortId: 'sonnet-5-5',"
    assert.equal(src.split(marker).length, 2, 'fixture marker must occur exactly once')
    const mutated = src.replace(marker, "  Object.freeze({ shortId: 'opus-5-7', label: 'Opus 5.7', fullId: 'claude-opus-5-7', contextWindow: 1_000_000 }),\n" + marker)
    const dir = mkdtempSync(join(tmpdir(), 'alias-unpriced-'))
    try {
      const file = join(dir, 'catalog.mjs')
      writeFileSync(file, mutated)
      const cat = await import(pathToFileURL(file).href)
      assert.equal(cat.resolveClaudeAliasTarget('opus'), 'claude-opus-5-7', 'fixture: the target moved to the unpriced row')
      assert.equal(cat.CLAUDE_PRICING_USD_PER_MTOK['claude-opus-5-7'], undefined, 'fixture: no pricing for it')
      assert.equal(cat.resolvePricingKey('opus'), 'claude-opus-4-8')
      assert.equal(cat.resolvePricingKey('opus[1m]'), 'claude-opus-4-8[1m]')
      assert.equal(cat.resolvePricingKey('sonnet'), 'claude-sonnet-5-5', 'other families unaffected')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('leaves the picker rows exactly as they were (alias rows stay pinned)', () => {
    const heads = Object.fromEntries(
      CLAUDE_FALLBACK_MODELS.filter(m => ['sonnet', 'opus', 'fable', 'haiku'].includes(m.id)).map(m => [m.id, m.fullId]),
    )
    assert.deepEqual(heads, {
      sonnet: 'claude-sonnet-4-6',
      opus: 'claude-opus-4-8',
      fable: 'claude-fable-5',
      haiku: 'claude-haiku-4-5',
    })
    assert.equal(createModelsRegistry({ overlay: new Map() }).resolveModelId('opus'), 'claude-opus-4-8')
  })

  it('only family alias names resolve', () => {
    for (const notAlias of ['opus-5-5', 'claude-opus-5-5', 'default', 'best', 'opusplan', '', null, undefined, 42]) {
      assert.equal(resolveClaudeAliasTarget(notAlias), null, String(notAlias))
    }
  })
})

describe('#8701 resolveBilledModelId — the reported model wins for an alias or an unset request', () => {
  it('an alias request is billed as the reported model', () => {
    assert.equal(resolveBilledModelId('opus', 'claude-opus-5-5-20261001'), 'claude-opus-5-5-20261001')
    assert.equal(resolveBilledModelId('opus[1m]', 'claude-opus-5-5'), 'claude-opus-5-5')
    assert.equal(resolveBilledModelId(undefined, 'claude-sonnet-5-5'), 'claude-sonnet-5-5')
    assert.equal(resolveBilledModelId('', 'claude-sonnet-5-5'), 'claude-sonnet-5-5')
  })

  it('a pinned request keeps its own id, even if the response names another', () => {
    assert.equal(resolveBilledModelId('claude-opus-4-8', 'claude-opus-5-5'), 'claude-opus-4-8')
    assert.equal(resolveBilledModelId('opus-5-5', 'claude-opus-4-8'), 'opus-5-5')
  })

  it('without a usable reported model the requested one stands', () => {
    assert.equal(resolveBilledModelId('opus', undefined), 'opus')
    assert.equal(resolveBilledModelId('opus', ''), 'opus')
    assert.equal(resolveBilledModelId('opus', 7), 'opus')
    assert.equal(resolveBilledModelId(undefined, null), undefined)
  })
})

function oneRoundStream(finalMessage) {
  return {
    async *[Symbol.asyncIterator]() {},
    async finalMessage() { return finalMessage },
  }
}

async function costOf(model, finalExtra) {
  const session = new ClaudeByokSession({ cwd: '/tmp', model })
  session._client = {
    messages: {
      stream: () => oneRoundStream({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
        ...finalExtra,
      }),
    },
  }
  let result = null
  session.on('result', (r) => { result = r })
  await session.start()
  await session.sendMessage('q')
  await session.destroy()
  return result?.cost
}

describe('#8701 a BYOK session started on an alias is priced as the model the response reports', () => {
  it('opus alias reporting Opus 4.8 is billed at the Opus 4.8 rates ($5 + $25)', async () => {
    assert.ok(Math.abs(await costOf('opus', { model: 'claude-opus-4-8' }) - 30) < 1e-9)
  })

  it('opus alias reporting a dated Opus 5.5 id is billed at the Opus 5.5 rates ($4 + $20)', async () => {
    assert.ok(Math.abs(await costOf('opus', { model: 'claude-opus-5-5-20261001' }) - 24) < 1e-9)
  })

  it('before any model is reported the alias target prices the turn (Opus 5.5)', async () => {
    assert.ok(Math.abs(await costOf('opus', {}) - 24) < 1e-9)
  })

  it('a session pinned to a full id ignores a different reported model', async () => {
    assert.ok(Math.abs(await costOf('claude-opus-4-8', { model: 'claude-opus-5-5' }) - 30) < 1e-9)
  })

  it('an alias reporting a model with no known rates falls back to the alias target', async () => {
    assert.ok(Math.abs(await costOf('opus', { model: 'claude-future-model-9-9' }) - 24) < 1e-9)
  })
})

describe('#8701 only the Claude rate table follows the reported model', () => {
  const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 }
  const cost = (rates) => computePromptCostUsd(usage, rates)

  it('a config-driven session with a discovered table prices an alias round by the requested model, not the reported one', async () => {
    // Discovered table (OpenRouter shape, per-token prices): `opus` $2 in / $10 out,
    // `claude-opus-5-5` $4 / $20. The flat block ($7 / $70) differs from both.
    const Cls = createAnthropicCompatibleSessionClass({
      id: 'alias-compat', baseUrl: 'https://compat.test/api', defaultModel: 'opus',
      pricing: { input: 7, output: 70, cacheRead: 0, cacheWrite: 0 },
      modelDiscovery: { url: 'https://compat.test/api/v1/models', format: 'openrouter' },
    })
    const body = { data: [
      { id: 'opus', name: 'Opus', context_length: 200000, pricing: { prompt: '0.000002', completion: '0.00001' } },
      { id: 'claude-opus-5-5', name: 'Opus 5.5', context_length: 1000000, pricing: { prompt: '0.000004', completion: '0.00002' } },
    ] }
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => body })
    await Cls.refreshModels({ registry: { updateModels: (i) => i, getModels() { return [] } }, fetchFn })
    const session = new Cls({ cwd: '/tmp', model: 'opus' })
    const fallback = session._getPricing('opus')
    assert.ok(Math.abs(cost(fallback) - 12) < 1e-6, 'fixture: the discovered opus rates are $2 + $10')
    const listed = session._roundPricing({ model: 'claude-opus-5-5' }, fallback, 'opus')
    assert.ok(Math.abs(cost(listed) - 12) < 1e-6, `listed reported model must not re-price; got ${cost(listed)}`)
    const unlisted = session._roundPricing({ model: 'claude-not-in-the-table' }, fallback, 'opus')
    assert.ok(Math.abs(cost(unlisted) - 12) < 1e-6, `unlisted reported model must not fall to the flat block; got ${cost(unlisted)}`)
  })

  it('any subclass that supplies its own _getPricing keeps the requested rates', () => {
    const own = Object.freeze({ input: 9, output: 90, cacheRead: 0, cacheWrite: 0 })
    class OwnRates extends ClaudeByokSession {
      _getPricing() { return own }
    }
    const session = new OwnRates({ cwd: '/tmp', model: 'opus' })
    const fallback = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
    assert.equal(session._roundPricing({ model: 'claude-opus-5-5' }, fallback, 'opus'), fallback)
  })

  it('the plain API-key session still follows the reported model for an alias', () => {
    const session = new ClaudeByokSession({ cwd: '/tmp', model: 'opus' })
    const fallback = session._getPricing('opus')
    const rates = session._roundPricing({ model: 'claude-opus-5-5' }, fallback, 'opus')
    assert.ok(Math.abs(cost(rates) - 24) < 1e-6, `expected Opus 5.5 rates ($4 + $20); got ${cost(rates)}`)
  })
})
