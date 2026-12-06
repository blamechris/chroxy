import { describe, it, expect } from 'vitest'
import type { ModelInfo } from './types'
import {
  modelPin,
  describeModelPin,
  presentModelChoices,
  describeActiveModel,
  formatActiveModelLabel,
  groupModelsForPicker,
  groupByIdPrefix,
  isSecondaryModelChoice,
  modelMatchesQuery,
  type ModelChoice,
} from './model-display'

// The claude-sdk roster that produced `Default (Sonnet 5.5 (pinned 5.5))` (#9580):
// an alias and a version pin share the label, and the server default is the pin.
const sdkRoster: ModelInfo[] = [
  { id: 'sonnet', fullId: 'sonnet', label: 'Sonnet 5.5' },
  { id: 'sonnet-5-5', fullId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'sonnet-4-6', fullId: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { id: 'opus', fullId: 'opus', label: 'Opus 5.5' },
  { id: 'fable-5-2', fullId: 'claude-fable-5-2', label: 'Fable 5.2' },
  { id: 'haiku-4-5-20251001', fullId: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
  { id: 'opus-4-1', fullId: 'claude-opus-4-1', label: 'Opus 4.1', offered: false },
]

describe('modelPin (#9580)', () => {
  it.each([
    ['sonnet', 'alias', undefined, undefined, false],
    ['claude-opus', 'alias', undefined, undefined, false],
    ['claude-sonnet-5-5', 'version', '5.5', undefined, false],
    ['claude-opus-4', 'version', '4', undefined, false],
    ['claude-haiku-4-5-20251001', 'snapshot', '4.5', '20251001', false],
    ['claude-opus-4-20250514', 'snapshot', '4', '20250514', false],
    ['claude-sonnet-4-6[1m]', 'version', '4.6', undefined, true],
  ])('%s → %s', (target, kind, version, date, oneM) => {
    const pin = modelPin(target)
    expect(pin?.kind).toBe(kind)
    expect(pin?.version).toBe(version)
    expect(pin?.date).toBe(date)
    expect(pin?.oneM).toBe(oneM)
  })
  it.each(['gpt-5.5', 'llama-3-1', 'anthropic/claude-sonnet-5.5', 'default', '', null])('has no pin outside the Claude grammar: %s', target => {
    expect(modelPin(target)).toBeNull()
  })
  it('explains each kind in words', () => {
    expect(describeModelPin(modelPin('claude-sonnet-5-5')!)).toEqual({
      badge: 'Pinned',
      explanation: 'Pinned to claude-sonnet-5-5: stays on Sonnet 5.5 when the sonnet alias moves to a newer release.',
    })
    expect(describeModelPin(modelPin('sonnet')!).badge).toBe('Latest')
    expect(describeModelPin(modelPin('claude-haiku-4-5-20251001')!).explanation).toContain('2025-10-01 snapshot')
  })
})

describe('describeActiveModel (#9580)', () => {
  it('says the model name once, with default and pin as separate fields', () => {
    const p = describeActiveModel(sdkRoster, null, 'sonnet-5-5', 'codex')
    expect(p.label).toBe('Sonnet 5.5')
    expect(p.isDefault).toBe(true)
    expect(p.pin?.kind).toBe('version')
    expect(p.unpinTo?.id).toBe('sonnet')
    expect(formatActiveModelLabel(sdkRoster, 'claude-sonnet-5-5', 'sonnet-5-5', 'claude-sdk')).toBe('Sonnet 5.5')
  })
  it('never folds pin or default text into the label', () => {
    for (const m of sdkRoster) {
      const label = formatActiveModelLabel(sdkRoster, m.id, 'sonnet-5-5', 'claude-sdk')
      expect(label).not.toMatch(/pinned|Default \(|provider alias/)
    }
  })
  it('offers no unpin for an alias, or when the roster has no alias row', () => {
    expect(describeActiveModel(sdkRoster, 'sonnet', null, 'claude-sdk').unpinTo).toBeNull()
    expect(describeActiveModel(sdkRoster, 'fable-5-2', null, 'claude-sdk')).toMatchObject({ pin: { kind: 'version' }, unpinTo: null })
  })
  it('unpins only to the same 1M variant', () => {
    const roster = [
      { id: 'sonnet', fullId: 'sonnet', label: 'Sonnet 5.5' },
      { id: 'sonnet[1m]', fullId: 'sonnet[1m]', label: 'Sonnet 5.5' },
      { id: 'sonnet-5-5[1m]', fullId: 'claude-sonnet-5-5[1m]', label: 'Sonnet 5.5' },
    ]
    expect(describeActiveModel(roster, 'sonnet-5-5[1m]', null, 'claude-sdk').unpinTo?.id).toBe('sonnet[1m]')
  })
  it('keeps a #8595 full-target disambiguation, which is not a pin descriptor', () => {
    const roster = [
      { id: 'alpha', fullId: 'claude-alpha-1-0', label: 'Custom' },
      { id: 'beta', fullId: 'claude-beta-1-0', label: 'Custom' },
    ]
    expect(formatActiveModelLabel(roster, 'alpha')).toBe('Custom (claude-alpha-1-0)')
  })
})

describe('presentModelChoices (#9580)', () => {
  it('strips only the descriptor it added, and keeps rows told apart by pin', () => {
    const rows = presentModelChoices(sdkRoster.slice(0, 2))
    expect(rows.map(r => r.label)).toEqual(['Sonnet 5.5 (provider alias)', 'Sonnet 5.5 (pinned 5.5)'])
    expect(rows.map(r => r.plainLabel)).toEqual(['Sonnet 5.5', 'Sonnet 5.5'])
    expect(rows.map(r => r.pin?.kind)).toEqual(['alias', 'version'])
  })
  it('marks a stripped 1M row so it is not mistaken for the base window', () => {
    const rows = presentModelChoices([
      { id: 'haiku-4-5', fullId: 'claude-haiku-4-5', label: 'Haiku 4.5' },
      { id: 'haiku-4-5[1m]', fullId: 'claude-haiku-4-5[1m]', label: 'Haiku 4.5' },
    ])
    expect(rows.map(r => r.plainLabel)).toEqual(['Haiku 4.5', 'Haiku 4.5 (1M)'])
  })
})

describe('groupModelsForPicker (#9580)', () => {
  const choices = presentModelChoices(sdkRoster)
  const ids = (rows: ModelChoice[]) => rows.map(r => r.id)

  it('lists default then active first and moves older, snapshot, redundant-pinned and retained rows to More', () => {
    const [group, ...rest] = groupModelsForPicker(choices, {
      defaultTarget: 'opus',
      activeTarget: 'claude-fable-5-2',
      fallbackGroup: { id: 'claude-sdk', label: 'Claude Code (SDK)' },
    })
    expect(rest).toEqual([])
    expect(group!.label).toBe('Claude Code (SDK)')
    expect(ids(group!.primary)).toEqual(['opus', 'fable-5-2', 'sonnet'])
    expect(ids(group!.more)).toEqual(['sonnet-5-5', 'sonnet-4-6', 'haiku-4-5-20251001', 'opus-4-1'])
  })
  it('never demotes the active or default model, even when it is pinned', () => {
    const [group] = groupModelsForPicker(choices, { defaultTarget: 'claude-sonnet-5-5', activeTarget: 'claude-haiku-4-5-20251001' })
    expect(ids(group!.primary).slice(0, 2)).toEqual(['sonnet-5-5', 'haiku-4-5-20251001'])
  })
  it('hides nothing for a provider without the Claude grammar', () => {
    const codex = presentModelChoices([
      { id: 'gpt-5.5', fullId: 'gpt-5.5', label: 'GPT-5.5' },
      { id: 'gpt-5.4', fullId: 'gpt-5.4', label: 'GPT-5.4' },
    ])
    const [group] = groupModelsForPicker(codex)
    expect(ids(group!.primary)).toEqual(['gpt-5.5', 'gpt-5.4'])
    expect(group!.more).toEqual([])
  })
  it('takes a caller grouping, so a large catalog splits by vendor without changing the algorithm', () => {
    const catalog = presentModelChoices([
      { id: 'anthropic/claude-sonnet-5.5', fullId: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5' },
      { id: 'openai/gpt-5.5', fullId: 'openai/gpt-5.5', label: 'GPT-5.5' },
      { id: 'anthropic/claude-opus-5.5', fullId: 'anthropic/claude-opus-5.5', label: 'Claude Opus 5.5' },
      { id: 'auto', fullId: 'auto', label: 'Auto router' },
    ])
    const groups = groupModelsForPicker(catalog, { groupOf: groupByIdPrefix, fallbackGroup: { id: 'openrouter', label: 'OpenRouter' } })
    expect(groups.map(g => [g.label, ids(g.primary)])).toEqual([
      ['anthropic', ['anthropic/claude-sonnet-5.5', 'anthropic/claude-opus-5.5']],
      ['openai', ['openai/gpt-5.5']],
      ['OpenRouter', ['auto']],
    ])
  })
  it('accepts a caller "More" rule', () => {
    const [group] = groupModelsForPicker(choices, { isSecondary: m => m.id.startsWith('o') })
    expect(ids(group!.more)).toEqual(['opus', 'opus-4-1'])
  })
  it('the default rule demotes an older version only when a newer one of the same family exists', () => {
    const rows = presentModelChoices([
      { id: 'a', fullId: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
      { id: 'b', fullId: 'claude-sonnet-4-10', label: 'Sonnet 4.10' },
      { id: 'c', fullId: 'claude-opus-4-1', label: 'Opus 4.1' },
    ])
    expect(rows.map(r => isSecondaryModelChoice(r, rows))).toEqual([true, false, false])
  })
})

describe('modelMatchesQuery (#9580)', () => {
  const [row] = presentModelChoices([{ id: 'sonnet-5-5', fullId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' }])
  it.each(['sonnet', 'SONNET 5', 'claude-sonnet', 'vendor'])('matches %s on label, id, target or group', q => {
    expect(modelMatchesQuery(row!, q, 'Vendor')).toBe(true)
  })
  it('rejects a non-match and accepts an empty query', () => {
    expect(modelMatchesQuery(row!, 'gpt')).toBe(false)
    expect(modelMatchesQuery(row!, '  ')).toBe(true)
  })
})
