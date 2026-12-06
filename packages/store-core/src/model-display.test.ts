import { describe, it, expect } from 'vitest'
import { findModelEntry, modelChoices, formatActiveModelLabel, modelDisplayTarget, isRetainedModel, modelsForNewSession, describeActiveModel } from './model-display'
import { mergeModelsByProvider, selectModelsForProvider } from './models-by-provider'

const models = [
  { id: 'haiku', fullId: 'haiku', label: 'Haiku 4.5' },
  { id: 'haiku-4-5', fullId: 'claude-haiku-4-5', label: 'Haiku 4.5' },
  { id: 'haiku-4-5-20251001', fullId: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
]

describe('model presentation (#8260)', () => {
  it('keeps distinct accepted aliases and pins with unambiguous labels and unchanged IDs', () => {
    const choices = modelChoices(models)
    expect(choices.map(m => m.id)).toEqual(models.map(m => m.id))
    expect(new Set(choices.map(m => m.label)).size).toBe(choices.length)
    expect(choices.map(m => m.label)).toEqual(['Haiku 4.5 (provider alias)', 'Haiku 4.5 (pinned 4.5)', 'Haiku 4.5 (pinned 20251001)'])
    expect(models[0]!.label).toBe('Haiku 4.5')
  })
  it('collapses only identical targets while preserving exact alias resolution', () => {
    const duplicate = { ...models[1]!, id: 'second-alias' }
    expect(modelChoices([...models, duplicate])).toHaveLength(3)
    expect(findModelEntry([...models, duplicate], 'second-alias')).toBe(duplicate)
  })
  it.each(['1-0', '1-0-20251001', '1-0[1m]'])('uses only the full target for cross-family descriptor collisions: %s (#8595)', suffix => {
    const alpha = Object.freeze({ id: 'alpha', fullId: `claude-alpha-${suffix}`, label: 'Custom' })
    const duplicate = Object.freeze({ ...alpha, id: 'second-alpha', label: 'Alias label' })
    const beta = Object.freeze({ id: 'beta', fullId: `claude-beta-${suffix}`, label: 'Custom' })
    const roster = Object.freeze([alpha, duplicate, beta])
    const choices = modelChoices(roster)

    expect(choices.map(m => m.label)).toEqual([
      `Custom (claude-alpha-${suffix})`,
      `Custom (claude-beta-${suffix})`,
    ])
    expect(choices.map(m => m.id)).toEqual(['alpha', 'beta'])
    expect(choices.map(m => m.fullId)).toEqual([alpha.fullId, beta.fullId])
    expect(roster.map(m => m.label)).toEqual(['Custom', 'Alias label', 'Custom'])
    expect(findModelEntry(roster, 'second-alpha')).toBe(duplicate)
    expect(findModelEntry(roster, alpha.fullId)).toBe(alpha)
    expect(formatActiveModelLabel(roster, 'second-alpha')).toBe(`Custom (claude-alpha-${suffix})`)
  })
  it('retains authored parenthesized text when replacing a colliding descriptor (#8595)', () => {
    const roster = [
      { id: 'alpha', fullId: 'claude-alpha-1-0', label: 'Custom (special)' },
      { id: 'beta', fullId: 'claude-beta-1-0', label: 'Custom (special)' },
    ]
    expect(modelChoices(roster).map(m => m.label)).toEqual([
      'Custom (special) (claude-alpha-1-0)',
      'Custom (special) (claude-beta-1-0)',
    ])
  })
  it('disambiguates authored labels that match a simplified full-target label (#8595)', () => {
    const roster = Object.freeze([
      Object.freeze({ id: 'alpha', fullId: 'claude-alpha-1-0', label: 'Custom' }),
      Object.freeze({ id: 'beta', fullId: 'claude-beta-1-0', label: 'Custom' }),
      Object.freeze({ id: 'gamma', fullId: 'claude-gamma-2-0', label: 'Custom (claude-alpha-1-0)' }),
    ])
    const choices = modelChoices(roster)
    expect(new Set(choices.map(m => m.label)).size).toBe(choices.length)
    expect(choices.map(m => m.label)).toEqual([
      'Custom (claude-alpha-1-0)',
      'Custom (claude-beta-1-0)',
      'Custom (claude-alpha-1-0) (claude-gamma-2-0)',
    ])
    expect(choices.map(m => m.id)).toEqual(['alpha', 'beta', 'gamma'])
    expect(choices.map(m => m.fullId)).toEqual(roster.map(m => m.fullId))
    expect(roster[2]!.label).toBe('Custom (claude-alpha-1-0)')
  })
  it('keeps resulting labels unique even when authored labels reserve later fallbacks (#8595)', () => {
    const roster = [
      { id: 'gamma', fullId: 'claude-gamma-2-0', label: 'Custom (claude-alpha-1-0)' },
      { id: 'delta', fullId: 'claude-delta-3-0', label: 'Custom (claude-alpha-1-0) (2)' },
      { id: 'alpha', fullId: 'claude-alpha-1-0', label: 'Custom' },
      { id: 'beta', fullId: 'claude-beta-1-0', label: 'Custom' },
    ]
    const choices = modelChoices(roster)
    expect(new Set(choices.map(m => m.label)).size).toBe(choices.length)
    expect(choices.map(m => m.label)).toEqual([
      'Custom (claude-alpha-1-0)',
      'Custom (claude-alpha-1-0) (2)',
      'Custom (claude-alpha-1-0) (3)',
      'Custom (claude-beta-1-0)',
    ])
    expect(choices.map(m => m.id)).toEqual(roster.map(m => m.id))
    expect(choices.map(m => m.fullId)).toEqual(roster.map(m => m.fullId))
  })
  it('resolves exact id before an earlier full-ID alias', () => {
    const collision = [{ id: 'other', fullId: 'haiku-4-5', label: 'Other' }, ...models]
    expect(findModelEntry(collision, 'haiku-4-5')).toBe(models[1])
    expect(findModelEntry(models, 'claude-haiku-4-5-20251001')).toBe(models[2])
  })
  it('labels unresolved provider defaults without Default(Default)', () => {
    expect(formatActiveModelLabel([{ id: 'default', fullId: 'default', label: 'Default' }], 'default', 'default')).toBe('Provider default')
    expect(formatActiveModelLabel([{ id: 'default', fullId: 'default', label: 'Opus 4.7' }], 'default', 'default')).toBe('Opus 4.7')
    expect(formatActiveModelLabel([{ id: 'default', fullId: 'claude-opus-4-7', label: 'Operator label' }], 'default')).toBe('Operator label')
    expect(formatActiveModelLabel(models, 'default')).toBe('Provider default')
    expect(formatActiveModelLabel(models, null)).toBe('Provider default')
    expect(formatActiveModelLabel(models, null, 'haiku', 'codex')).toBe('Haiku 4.5')
  })
  it('matches the default by provider target when accepted aliases share a target', () => {
    const shared = [{ id: 'a', fullId: 'same-target', label: 'Shared' }, { id: 'b', fullId: 'same-target', label: 'Shared' }]
    expect(formatActiveModelLabel(shared, 'b', 'a')).toBe('Shared')
    expect(describeActiveModel(shared, 'b', 'a').isDefault).toBe(true)
    expect(describeActiveModel(shared, 'same-target', 'a').isDefault).toBe(true)
    expect(modelChoices(shared)).toHaveLength(1)
  })
  it('resolves a null active model to the known default target for display only', () => {
    const roster = [{ id: 'haiku', fullId: 'claude-haiku-4-5', label: 'Haiku 4.5' }]
    expect(modelDisplayTarget(roster, null, 'haiku', 'codex')).toBe('claude-haiku-4-5')
    expect(formatActiveModelLabel(roster, null, 'haiku', 'codex')).toBe('Haiku 4.5')
    expect(describeActiveModel(roster, null, 'haiku', 'codex').isDefault).toBe(true)
    expect(findModelEntry(roster, null)).toBeUndefined()
  })
  it('formats absent dated running IDs without selecting an undated row', () => {
    const dated = 'claude-haiku-4-5-20251101'
    expect(findModelEntry(models, dated)).toBeUndefined()
    expect(formatActiveModelLabel(models, dated, null, 'claude-sdk')).toBe('Haiku 4.5')
    expect(describeActiveModel(models, dated, null, 'claude-sdk').pin).toMatchObject({ kind: 'snapshot', date: '20251101' })
    expect(formatActiveModelLabel(models, dated, null, 'codex')).toBe(dated)
    expect(formatActiveModelLabel(models, 'claude-haiku-4-6', null, 'claude-sdk')).toBe('claude-haiku-4-6')
  })
  it('retains 1M targets separately and never borrows a base window label', () => {
    const long = { id: 'haiku-4-5[1m]', fullId: 'claude-haiku-4-5[1m]', label: 'Haiku 4.5' }
    expect(modelChoices([...models, long]).map(m => m.label)).toContain('Haiku 4.5 (pinned 4.5, 1M)')
    expect(formatActiveModelLabel(models, 'claude-haiku-4-5-20251101[1m]', null, 'claude-sdk')).toBe('Haiku 4.5 (1M)')
    expect(describeActiveModel(models, 'claude-haiku-4-5-20251101[1m]', null, 'claude-sdk').pin).toMatchObject({ kind: 'snapshot', oneM: true })
  })
  it('uses only the selected provider roster', () => {
    let map = mergeModelsByProvider({}, 'claude-sdk', { models, defaultModelId: 'haiku' })
    map = mergeModelsByProvider(map, 'codex', { models: [{ id: 'gpt', fullId: 'gpt', label: 'GPT' }], defaultModelId: 'gpt' })
    const roster = selectModelsForProvider(map, 'codex')
    expect(formatActiveModelLabel(roster.models, 'haiku', roster.defaultModelId, 'codex')).toBe('haiku')
  })
})

describe('current model versus new-session recommendation (#8603)', () => {
  const roster = [
    { id: 'sonnet-5-5', fullId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { id: 'fable-5-1', fullId: 'claude-fable-5-1', label: 'Fable 5.1' },
    { id: 'default', fullId: 'default', label: 'Provider default' },
  ]
  it.each([undefined, 'claude-sdk', 'claude-cli', 'claude-tui', 'docker-sdk'])('keeps unknown Claude neutral for %s', provider => {
    expect(formatActiveModelLabel(roster, null, 'sonnet-5-5', provider)).toBe('Provider default')
    expect(modelDisplayTarget(roster, null, 'sonnet-5-5', provider)).toBeNull()
  })
  it.each(['codex', 'gemini', 'custom', 'docker-ollama'])('retains named producer fallback for %s', provider => {
    expect(formatActiveModelLabel(roster, null, 'sonnet-5-5', provider)).toBe('Sonnet 5.5')
    expect(describeActiveModel(roster, null, 'sonnet-5-5', provider).isDefault).toBe(true)
    expect(modelDisplayTarget(roster, null, 'sonnet-5-5', provider)).toBe('claude-sonnet-5-5')
  })
  it('preserves concrete observations, fresh pinned Sonnet and explicit upstream sentinel', () => {
    expect(formatActiveModelLabel(roster, 'claude-fable-5-1', 'sonnet-5-5', 'claude-sdk')).toBe('Fable 5.1')
    expect(formatActiveModelLabel(roster, 'claude-sonnet-5-5', 'sonnet-5-5', 'claude-sdk')).toBe('Sonnet 5.5')
    expect(describeActiveModel(roster, 'claude-sonnet-5-5', 'sonnet-5-5', 'claude-sdk').isDefault).toBe(true)
    expect(modelDisplayTarget(roster, 'default', 'sonnet-5-5', 'claude-sdk')).toBe('default')
  })
})

describe('retained (offered: false) rows (#9013)', () => {
  const live = { id: 'opus', fullId: 'claude-opus-5-5', label: 'Opus 5.5' }
  const retained = { id: 'opus-4-1', fullId: 'claude-opus-4-1', label: 'Opus 4.1', offered: false as const }
  it('isRetainedModel is true only for offered === false', () => {
    expect(isRetainedModel(retained)).toBe(true)
    expect(isRetainedModel(live)).toBe(false)
    expect(isRetainedModel(undefined)).toBe(false)
  })
  it('modelsForNewSession drops retained rows and keeps the rest in order', () => {
    expect(modelsForNewSession([retained, live]).map(m => m.id)).toEqual(['opus'])
    expect(modelsForNewSession([live])).toEqual([live])
  })
  it('modelChoices keeps the marker so a picker can render the hint', () => {
    expect(modelChoices([live, retained]).find(m => m.id === 'opus-4-1')?.offered).toBe(false)
  })
})
