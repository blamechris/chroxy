import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  CLAUDE_FALLBACK_MODELS,
  CLAUDE_PRICING_USD_PER_MTOK,
  resolvePricingKey,
  claudeModelMetadata,
  resolveClaudeContextWindow,
  claudeDeriveId,
  DEFAULT_CONTEXT_WINDOW,
  ONE_M_SUFFIX,
} from '../src/claude-model-catalog.js'
import { computePromptCostUsd } from '../src/models.js'

/**
 * #6201 (OCP) — the Claude model catalog (MODEL_METADATA roster + its derived
 * pricing/fallback tables + the resolvePricingKey/claudeModelMetadata accessors)
 * was relocated VERBATIM out of models.js's central tables into this provider-
 * family module, inverting ownership so models.js consumes the catalog rather
 * than owning it.
 *
 * models.test.js + models-metadata-derivation.test.js already pin the derived
 * tables THROUGH models.js's re-exports + getModelPricing(). This suite pins the
 * SOURCE-OF-TRUTH module directly, covering the accessors that were either
 * internal (resolvePricingKey, CLAUDE_PRICING_USD_PER_MTOK) or brand-new
 * (claudeModelMetadata — the helper the five Claude session classes now delegate
 * to). Same intent as the DeepSeek slice (#6365): make the relocation provably
 * pure by value, not just by shape.
 */
describe('claude-model-catalog (#6201 OCP characterization)', () => {
  it('CLAUDE_PRICING_USD_PER_MTOK matches the exact published rates (USD/Mtok)', () => {
    assert.deepEqual(CLAUDE_PRICING_USD_PER_MTOK['claude-sonnet-4-6'], {
      input: 3.00, output: 15.00, cacheRead: 0.30, cacheWrite: 3.75,
    })
    assert.deepEqual(CLAUDE_PRICING_USD_PER_MTOK['claude-opus-4-8'], {
      input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25,
    })
    assert.deepEqual(CLAUDE_PRICING_USD_PER_MTOK['claude-opus-4-8[1m]'], {
      input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25,
      longContext: {
        thresholdInputTokens: 200_000,
        input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25,
      },
    })
    assert.deepEqual(CLAUDE_PRICING_USD_PER_MTOK['claude-haiku-4-5'], {
      input: 1.00, output: 5.00, cacheRead: 0.10, cacheWrite: 1.25,
    })
  })

  it('prices exactly the intended keys — fable GA, no unverified-pricing $0 (#6219 revert)', () => {
    assert.deepEqual(Object.keys(CLAUDE_PRICING_USD_PER_MTOK).sort(), [
      'claude-fable-5',
      'claude-fable-5-1',
      'claude-fable-5-1[1m]',
      'claude-fable-5[1m]',
      'claude-haiku-4-5',
      'claude-haiku-5-5',
      'claude-haiku-5-5[1m]',
      'claude-opus-4-8',
      'claude-opus-4-8[1m]',
      'claude-opus-5-5',
      'claude-opus-5-5[1m]',
      'claude-opus-5-6',
      'claude-opus-5-6[1m]',
      'claude-sonnet-4-6',
      'claude-sonnet-5-5',
      'claude-sonnet-5-5[1m]',
    ])
    // Fable is a 1M model, so it carries an explicit `claude-fable-5[1m]` key.
    // Its pricing is FLAT — the [1m] rates and the longContext tier equal the
    // base rates (no >200K premium), which keeps cost correct AND gives the
    // #4106 drift guard the longContext block it needs so it does not warn.
    assert.ok('claude-fable-5' in CLAUDE_PRICING_USD_PER_MTOK)
    assert.ok('claude-fable-5[1m]' in CLAUDE_PRICING_USD_PER_MTOK)
    assert.deepEqual(CLAUDE_PRICING_USD_PER_MTOK['claude-fable-5'], {
      input: 10.00, output: 50.00, cacheRead: 1.00, cacheWrite: 12.50,
    })
    assert.equal(CLAUDE_PRICING_USD_PER_MTOK['claude-fable-5[1m]'].input, 10.00)
    assert.equal(
      CLAUDE_PRICING_USD_PER_MTOK['claude-fable-5[1m]'].longContext.input, 10.00,
      'fable is flat — the >200K longContext rate equals base',
    )
  })

  it('keeps pricing entries (incl. the nested longContext premium) deep-frozen', () => {
    assert.ok(Object.isFrozen(CLAUDE_PRICING_USD_PER_MTOK))
    assert.ok(Object.isFrozen(CLAUDE_PRICING_USD_PER_MTOK['claude-opus-4-8']))
    const oneM = CLAUDE_PRICING_USD_PER_MTOK['claude-opus-4-8[1m]']
    assert.ok(Object.isFrozen(oneM))
    assert.ok(Object.isFrozen(oneM.longContext))
  })

  it('CLAUDE_FALLBACK_MODELS preserves the exact roster, order, and windows', () => {
    assert.deepStrictEqual([...CLAUDE_FALLBACK_MODELS], [
      { id: 'sonnet', label: 'Sonnet', fullId: 'claude-sonnet-4-6', contextWindow: 200_000 },
      { id: 'opus', label: 'Opus', fullId: 'claude-opus-4-8', contextWindow: 1_000_000 },
      { id: 'fable', label: 'Fable', fullId: 'claude-fable-5', contextWindow: 1_000_000 },
      { id: 'haiku', label: 'Haiku', fullId: 'claude-haiku-4-5', contextWindow: 200_000 },
      { id: 'sonnet-5-5', label: 'Sonnet 5.5', fullId: 'claude-sonnet-5-5', contextWindow: 1_000_000 },
      { id: 'opus-5-5', label: 'Opus 5.5', fullId: 'claude-opus-5-5', contextWindow: 1_000_000 },
      { id: 'opus-5-6', label: 'Opus 5.6', fullId: 'claude-opus-5-6', contextWindow: 1_000_000 },
      { id: 'fable-5-1', label: 'Fable 5.1', fullId: 'claude-fable-5-1', contextWindow: 1_000_000 },
      { id: 'haiku-5-5', label: 'Haiku 5.5', fullId: 'claude-haiku-5-5', contextWindow: 1_000_000 },
    ])
    assert.ok(Object.isFrozen(CLAUDE_FALLBACK_MODELS))
    for (const m of CLAUDE_FALLBACK_MODELS) assert.ok(Object.isFrozen(m), `${m.id} frozen`)
  })

  describe('resolvePricingKey — every resolution branch', () => {
    it('resolves a verbatim full id', () => {
      assert.equal(resolvePricingKey('claude-opus-4-8'), 'claude-opus-4-8')
      assert.equal(resolvePricingKey('claude-sonnet-4-6'), 'claude-sonnet-4-6')
    })

    it('resolves a bare family alias to the newest generation of that family (#8701)', () => {
      assert.equal(resolvePricingKey('opus'), 'claude-opus-5-6')
      assert.equal(resolvePricingKey('haiku'), 'claude-haiku-5-5')
    })

    it('resolves a roster short id via the fallback set', () => {
      assert.equal(resolvePricingKey('opus-5-5'), 'claude-opus-5-5')
      assert.equal(resolvePricingKey('haiku-5-5'), 'claude-haiku-5-5')
    })

    it('strips a dated full id back to the family head', () => {
      assert.equal(resolvePricingKey('claude-opus-4-8-20251201'), 'claude-opus-4-8')
    })

    it('re-attaches [1m] so the longContext premium entry wins (#4105/#4107)', () => {
      // short-form + [1m], dated + [1m], and verbatim + [1m] all reach the premium key.
      assert.equal(resolvePricingKey('opus[1m]'), 'claude-opus-5-6[1m]')
      assert.equal(resolvePricingKey('claude-opus-4-8-20251201[1m]'), 'claude-opus-4-8[1m]')
      assert.equal(resolvePricingKey('claude-opus-4-8[1m]'), 'claude-opus-4-8[1m]')
    })

    it('returns null for unknown / empty / non-string ids', () => {
      assert.equal(resolvePricingKey('gpt-5'), null)
      assert.equal(resolvePricingKey(''), null)
      assert.equal(resolvePricingKey(null), null)
      assert.equal(resolvePricingKey(undefined), null)
    })
  })

  describe('claudeModelMetadata — the shared getModelMetadata() helper', () => {
    it('strips the claude- prefix and derives the window heuristically', () => {
      assert.deepEqual(claudeModelMetadata('claude-sonnet-4-6'), {
        id: 'sonnet-4-6', label: 'sonnet-4-6', fullId: 'claude-sonnet-4-6',
        contextWindow: 200_000, description: '',
      })
      assert.deepEqual(claudeModelMetadata('claude-opus-4-8'), {
        id: 'opus-4-8', label: 'opus-4-8', fullId: 'claude-opus-4-8',
        contextWindow: 1_000_000, description: '',
      })
    })

    it('honours the [1m] long-context suffix', () => {
      assert.equal(claudeModelMetadata('claude-opus-4-8[1m]').contextWindow, 1_000_000)
      assert.equal(claudeModelMetadata('claude-opus-4-8[1m]').id, 'opus-4-8[1m]')
    })

    it('passes a non-claude id through (BYOK reuses claude-shaped metadata)', () => {
      assert.deepEqual(claudeModelMetadata('gpt-5'), {
        id: 'gpt-5', label: 'gpt-5', fullId: 'gpt-5',
        contextWindow: DEFAULT_CONTEXT_WINDOW, description: '',
      })
    })

    it('returns null for empty / non-string ids', () => {
      assert.equal(claudeModelMetadata(''), null)
      assert.equal(claudeModelMetadata(null), null)
      assert.equal(claudeModelMetadata(42), null)
    })
  })

  describe('end-to-end cost through computePromptCostUsd (relocation is pure)', () => {
    it('bills a sub-threshold opus turn at base rates', () => {
      // 1M input + 1M output at base opus → 1*5.00 + 1*25.00 = 30.00.
      const cost = computePromptCostUsd(
        { input_tokens: 1_000_000, output_tokens: 1_000_000 },
        CLAUDE_PRICING_USD_PER_MTOK['claude-opus-4-8'],
      )
      assert.ok(Math.abs(cost - 30.00) < 1e-6, `got ${cost}`)
    })

    it('bills an over-threshold opus[1m] turn at flat rates (no >200K premium)', () => {
      // 300K input (>200K threshold) + 100K output at flat rate (Opus 4.8 has no
      // long-context premium) → 0.3*5.00 + 0.1*25.00 = 1.50 + 2.50 = 4.00.
      const cost = computePromptCostUsd(
        { input_tokens: 300_000, output_tokens: 100_000 },
        CLAUDE_PRICING_USD_PER_MTOK['claude-opus-4-8[1m]'],
      )
      assert.ok(Math.abs(cost - 4.00) < 1e-6, `got ${cost}`)
    })
  })

  it('exports the shared constants under their canonical names', () => {
    assert.equal(DEFAULT_CONTEXT_WINDOW, 200_000)
    assert.equal(ONE_M_SUFFIX, '[1m]')
    assert.equal(resolveClaudeContextWindow('claude-opus-4-8'), 1_000_000)
    assert.equal(claudeDeriveId('claude-opus-4-8'), 'opus-4-8')
  })
})
